import { expect, it } from 'vitest'
import { askDocumentResponse } from '../src/index'

it('shows an unanswered record lookup with the next step in ordinary text', async () => {
  const body = await askDocumentResponse('repairs.example', {
    protocol: 'nlweb/0.5',
    query: 'Where is my order?',
    status: 'unanswered',
    answer: null,
    results: [],
    message: 'Check your receipt or contact the business. <b>Next</b>',
  })!.text()
  expect(body).toContain('No answer yet')
  expect(body).toContain('Check your receipt or contact the business. &lt;b&gt;Next&lt;/b&gt;')
  expect(body).not.toContain('<b>Next</b>')
})
