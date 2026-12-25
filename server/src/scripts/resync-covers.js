// Prüft alle Bücher auf ein Titelbild und lädt fehlende über die ISBN nach.
//
//   node src/scripts/resync-covers.js --dry-run   nur zählen, nichts ändern
//   node src/scripts/resync-covers.js             DNB, Open Library, Google Books
//   node src/scripts/resync-covers.js --amazon    zusätzlich Amazon
//
// Vorhandene Cover (auch eigene Fotos) bleiben unberührt. Ein Eintrag, dessen
// Bilddatei fehlt, zählt als "kein Cover". Beliebig oft wiederholbar.

import 'dotenv/config'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { pool } from '../db/pool.js'
import * as coverStore from '../services/coverStore.js'
import { fetchJson } from '../services/isbnLookup/common.js'
import { createRateLimiter } from '../services/rateLimiter.js'
import { isbn13To10 } from '../validation/isbn.js'

const args = process.argv.slice(2)
const unknown = args.filter(arg => !['--dry-run', '--amazon'].includes(arg))
if (unknown.length > 0) {
    console.error(`Unbekannte Option: ${unknown.join(', ')}`)
    process.exit(1)
}
const dryRun = args.includes('--dry-run')

const OPENLIBRARY_BATCH = 50
const openLibraryCovers = new Map()     // isbn13 -> Cover-ID, wird vorab gefüllt

// Jede Quelle liefert zu einer ISBN eine Bildadresse oder null.
// saveAs: Wert für book.cover_source. Die Datenbank kennt "amazon" nicht,
// darum gelten diese Bilder wie beim HandyLib-Import als "upload".
const SOURCES = [
    {
        name: 'DNB', saveAs: 'dnb', limit: createRateLimiter(500),
        url: async isbn13 => `https://portal.dnb.de/opac/mvb/cover?isbn=${isbn13}`,
    },
    {
        name: 'Open Library', saveAs: 'openlibrary', limit: createRateLimiter(1000),
        url: async isbn13 => {
            const id = openLibraryCovers.get(isbn13)
            return id ? `https://covers.openlibrary.org/b/id/${id}-L.jpg` : null
        },
    },
    {
        name: 'Amazon', saveAs: 'upload', limit: createRateLimiter(1000), optional: '--amazon',
        url: async isbn13 => {
            const isbn10 = isbn13To10(isbn13)
            return isbn10 ? `https://m.media-amazon.com/images/P/${isbn10}.01._SCLZZZZZZZ_.jpg` : null
        },
    },
    {
        name: 'Google Books', saveAs: 'google', limit: createRateLimiter(1000),
        url: async isbn13 => {
            const params = new URLSearchParams({ q: `isbn:${isbn13}`, maxResults: '1' })
            if (process.env.GOOGLE_BOOKS_API_KEY) params.set('key', process.env.GOOGLE_BOOKS_API_KEY)
            const json = await fetchJson(`https://www.googleapis.com/books/v1/volumes?${params}`)
            const image = json?.items?.[0]?.volumeInfo?.imageLinks?.thumbnail
            return image ? image.replace(/^http:/, 'https:').replace('&edge=curl', '') : null
        },
    },
].filter(source => !source.optional || args.includes(source.optional))
    .map(source => ({ ...source, saved: 0, errors: 0, blocked: false }))

async function coverFilesExist(coverPath) {
    if (!coverPath) return false
    try {
        for (const name of [coverPath, coverPath.replace(/\.webp$/, '_thumb.webp')]) {
            await access(path.join(coverStore.coversDir(), name))
        }
        return true
    } catch {
        return false
    }
}

// 50 ISBNs pro Anfrage, statt für jedes Buch einzeln zu fragen
async function loadOpenLibraryCovers(isbns) {
    for (let i = 0; i < isbns.length; i += OPENLIBRARY_BATCH) {
        const batch = isbns.slice(i, i + OPENLIBRARY_BATCH)
        const keys = batch.map(isbn => `ISBN:${isbn}`).join(',')
        try {
            const json = await fetchJson(`https://openlibrary.org/api/books?bibkeys=${keys}&format=json&jscmd=details`)
            for (const isbn of batch) {
                const id = json[`ISBN:${isbn}`]?.details?.covers?.find(c => Number.isInteger(c) && c > 0)
                if (id) openLibraryCovers.set(isbn, id)
            }
        } catch (err) {
            console.warn(`Open Library: Abfrage ${i + 1}–${i + batch.length} fehlgeschlagen (${err.message})`)
        }
        await new Promise(resolve => setTimeout(resolve, 500))
    }
}

// Ergebnis: tempId des ersten brauchbaren Bilds oder null
async function findCover(isbn13) {
    for (const source of SOURCES) {
        if (source.blocked) continue
        try {
            const tempId = await source.limit(async () => {
                const url = await source.url(isbn13)
                return url ? coverStore.downloadToTemp(url, source.saveAs) : null
            })
            if (tempId) return { tempId, source }
        } catch (err) {
            // Kein Bild oder Platzhalter (z. B. 1 x 1 Pixel): nächste Quelle
            if (err instanceof coverStore.InvalidImageError || err.message === 'HTTP 404') continue
            source.errors++
            if (err.message === 'HTTP 403' || err.message === 'HTTP 429') {
                source.blocked = true
                console.warn(`${source.name} sperrt weitere Anfragen (${err.message}), wird übersprungen`)
            }
        }
    }
    return null
}

async function saveCover(book, { tempId, source }) {
    const { coverPath, coverSource } = await coverStore.commitTemp(tempId, book.id)
    // Nur speichern, wenn in der Zwischenzeit niemand ein Cover gesetzt hat
    const { rowCount } = await pool.query(
        `UPDATE book SET cover_path = $2, cover_source = $3
          WHERE id = $1 AND cover_path IS NOT DISTINCT FROM $4`,
        [book.id, coverPath, coverSource, book.cover_path]
    )
    if (rowCount === 0) {
        await coverStore.removeCoverFiles(coverPath)
        return false
    }
    source.saved++
    return true
}

async function main() {
    await coverStore.ensureDirs()
    const { rows: books } = await pool.query(
        `SELECT id, title, isbn13, cover_path, room, furniture_name, slot_label
           FROM book_with_location
          ORDER BY room NULLS LAST, furniture_name, slot_sort_order, lower(title), id`
    )

    const missing = []
    for (const book of books) {
        if (!(await coverFilesExist(book.cover_path))) missing.push(book)
    }
    const lostFiles = missing.filter(book => book.cover_path).length
    const searchable = missing.filter(book => book.isbn13)

    console.log(`${books.length} Bücher geprüft: ${books.length - missing.length} mit Cover, ${missing.length} ohne` +
        ` (davon ${lostFiles} mit verlorener Bilddatei, ${missing.length - searchable.length} ohne ISBN)`)
    if (dryRun || missing.length === 0) return

    console.log(`Suche Cover für ${searchable.length} Bücher ...`)
    await loadOpenLibraryCovers([...new Set(searchable.map(book => book.isbn13))])

    const done = new Set()
    for (const [index, book] of searchable.entries()) {
        const hit = await findCover(book.isbn13)
        if (hit && await saveCover(book, hit)) done.add(book.id)
        if ((index + 1) % 25 === 0) console.log(`  ${index + 1} / ${searchable.length}, ${done.size} gefunden`)
    }

    const rest = missing.filter(book => !done.has(book.id))
    console.log(`\nFertig: ${done.size} neue Cover, ${rest.length} Bücher weiterhin ohne`)
    for (const source of SOURCES) {
        console.log(`  ${source.name}: ${source.saved} gespeichert, ${source.errors} Fehler`)
    }
    if (rest.length > 0) {
        console.log('\nOhne Cover (zum Fotografieren, nach Standort sortiert):')
        for (const book of rest) {
            console.log(`  ${book.furniture_name}, ${book.slot_label}: ${book.title} (${book.isbn13?.trim() ?? 'keine ISBN'})`)
        }
    }
}

try {
    await main()
} catch (err) {
    console.error('Abbruch:', err)
    process.exitCode = 1
} finally {
    await pool.end()
}
