import { describe, expect, it } from 'vitest'
import { withHAReason } from '../ha-error-message'

const haError = (code: string, message: string) => Object.assign(new Error(message), { code })

describe('withHAReason', () => {
  it('adds what Home Assistant said', () => {
    expect(withHAReason('Failed', haError('invalid_info', "Area 'x' not found."))).toBe(
      "Failed: Area 'x' not found."
    )
  })

  it('explains a missing administrator permission', () => {
    expect(withHAReason('Failed', haError('unauthorized', 'Unauthorized'))).toContain(
      'administrator'
    )
  })

  it('leaves internal errors out', () => {
    expect(withHAReason('Failed', new TypeError('x is undefined'))).toBe('Failed')
  })
})
