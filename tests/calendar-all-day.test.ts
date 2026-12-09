// The calendar app stores an all-day event's `end` as its LAST day, at local
// midnight like its start. iCalendar's DTEND is the day after, so the parser
// takes one day off, and never lets the end go before the start.

import { strToU8 } from 'fflate'
import { describe, expect, it } from 'vitest'
import { parseCalendarEntry } from '~/tinycld/google-takeout-import/lib/takeout-import/parsers/calendar'

const ICS_PATH = 'Takeout/Calendar/work.ics'

function parseOne(lines: string[]) {
    const ics = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'BEGIN:VEVENT',
        'UID:e1',
        'SUMMARY:Trip',
        ...lines,
        'END:VEVENT',
        'END:VCALENDAR',
    ].join('\r\n')
    const event = parseCalendarEntry(ICS_PATH, strToU8(ics)).calendar?.events[0]
    if (!event) throw new Error('no event parsed')
    return event
}

function localDay(year: number, month: number, day: number) {
    return new Date(year, month - 1, day).toISOString()
}

describe('calendar parser all-day end', () => {
    it('stores a one-day event with its end on its start day', () => {
        const event = parseOne(['DTSTART;VALUE=DATE:20250126', 'DTEND;VALUE=DATE:20250127'])
        expect(event.all_day).toBe(true)
        expect(event.start).toBe(localDay(2025, 1, 26))
        expect(event.end).toBe(localDay(2025, 1, 26))
    })

    it('stores the last day of a multi-day event', () => {
        const event = parseOne(['DTSTART;VALUE=DATE:20250126', 'DTEND;VALUE=DATE:20250129'])
        expect(event.end).toBe(localDay(2025, 1, 28))
    })

    it('stores the last day across a month end', () => {
        const event = parseOne(['DTSTART;VALUE=DATE:20250131', 'DTEND;VALUE=DATE:20250202'])
        expect(event.end).toBe(localDay(2025, 2, 1))
    })

    it('uses the start when DTEND equals DTSTART', () => {
        const event = parseOne(['DTSTART;VALUE=DATE:20250126', 'DTEND;VALUE=DATE:20250126'])
        expect(event.end).toBe(localDay(2025, 1, 26))
    })

    it('uses the start when DTEND is missing', () => {
        const event = parseOne(['DTSTART;VALUE=DATE:20250126'])
        expect(event.end).toBe(localDay(2025, 1, 26))
    })

    it('keeps a timed event end as DTEND', () => {
        const event = parseOne(['DTSTART:20250126T100000Z', 'DTEND:20250126T110000Z'])
        expect(event.all_day).toBe(false)
        expect(event.end).toBe('2025-01-26T11:00:00.000Z')
    })
})
