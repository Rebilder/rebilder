import { describe, it, expect } from 'vitest'
import {
  buildAskIntentSignals,
  buildProtocolIntentSignals,
  extractUrlIntentSignals,
  scrubQueryText,
  stampIntentSignalHeaders,
  readIntentSignalHeaders,
  INTENT_HEADER_QUERY,
} from '../src'
import { classifyDemand } from '../src/demand'
describe('private status questions', () => {
  it.each([
    'What time is my appointment?',
    'What time does my appointment start?',
    'When does our booking end?',
    'What day do our sessions start?',
    'Has my fitted blind been dispatched?',
    'Have our spare switches arrived?',
    'Has our replacement handbook been sent out?',
    'Have you posted my repaired shoes?',
    'Did you mail our spare badges yet?',
    'Did our spare badges ship?',
    'Were our access passes delivered?',
    'When will my repaired shoes be sent?',
    'When did you post my parts?',
    'Have you sent our certificate?',
    'When does my next class begin?',
    'When does appointment #550 finish?',
    'When does my reservation begin?',
    'When does my order arrive?',
    'What date does our parcel arrive?',
    'How much did my last session cost?',
    'On which day does my appointment start?',
    'When did our delivery arrive?',
    'What time does my next reservation finish?',
    'How much did our booking cost?',
    'When does my next piano lesson start?',
    'What time do my lessons start?',
    'Has our order shipped?',
    'Did you refund my deposit?',
    'How much did I pay at checkout?',
  ])('keeps counts and omits status lookup text for %s', (query) => {
    expect(scrubQueryText(query)).toBeNull()
    expect(
      extractUrlIntentSignals('https://studio.example/?q=' + encodeURIComponent(query)),
    ).toEqual({})
    expect(buildAskIntentSignals({ query, status: 'unanswered', resultCount: 0 })).toEqual({
      tool: 'http.ask',
      ask_channel: 'http',
      ask_status: 'unanswered',
      result_count: 0,
    })
    for (const tool of ['mcp.ask_business', 'a2a.ask_business']) {
      const signals = buildProtocolIntentSignals({ tool, query, resultCount: 0 })
      expect(signals).toEqual({ tool, result_count: 0 })
      const headers = new Headers()
      stampIntentSignalHeaders(headers, signals)
      expect(headers.get(INTENT_HEADER_QUERY)).toBeNull()
      headers.set(INTENT_HEADER_QUERY, encodeURIComponent(query))
      expect(readIntentSignalHeaders(headers)).toEqual(signals)
      expect(
        classifyDemand({
          requesterKind: 'protocol',
          url: 'https://studio.example/ask',
          intentSignals: { ...signals, query },
          responsePath: 'protocol',
          responseCoverage: 'sourced',
        }),
      ).toMatchObject({ commercial: false, unfulfilled: false })
    }
  })
  it.each([
    'How do I check a payment?',
    'Can you send my repaired shoes by post?',
    'How do I find out if you mailed my certificate?',
    'Do you deliver my replacement copy?',
    'How are replacement brochures sent?',
    'Will my package arrive by Friday if I order today?',
    'Can I bring my own boots?',
    'If you post my badges, what will I pay?',
    'What is included with my repair?',
    'When are repaired boots usually sent?',
    'How can I check whether my shoes have been posted?',
    'Can I book a class?',
    'Where do I find my invoice?',
    'When will you charge my card for a rental?',
    'What is your return policy?',
    'How much is a haircut?',
    'How much does a piano lesson cost?',
    'What time does the lesson start?',
    'When does your booking desk open?',
    'What time do I need to arrive for my appointment?',
    'When will you charge my card for the session?',
    'Can I book an appointment?',
    'Can my child start piano lessons?',
  ])('preserves a public question for %s', (query) => {
    expect(scrubQueryText(query)).toBe(query)
  })
})
