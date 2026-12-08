import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { MeasureSender } from './measures'

type Measures = { measures: { measure: string; seconds: number }[] }

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

function sender(post: (path: string, body: Measures) => Promise<unknown> = () => Promise.resolve()) {
  const sent: [string, Measures][] = []
  const measures = new MeasureSender('p1', {
    every: 1000,
    post: (path, body) => {
      sent.push([path, body])
      return post(path, body)
    },
  })
  return { measures, sent }
}

test('the measures leave together on the next tick, and nothing leaves when none waits', () => {
  const { measures, sent } = sender()
  measures.record('render', 0.012)
  measures.record('ack', 0.2)
  expect(sent).toEqual([])
  vi.advanceTimersByTime(1000)
  expect(sent).toEqual([['/v1/pages/p1/measures', { measures: [{ measure: 'render', seconds: 0.012 }, { measure: 'ack', seconds: 0.2 }] }]])
  vi.advanceTimersByTime(1000)
  expect(sent).toHaveLength(1)
})

test('a full batch of 100 leaves at once, and a time longer than Editing takes is sent as 60 s', () => {
  const { measures, sent } = sender()
  measures.record('interactive', 75)
  for (let i = 0; i < 99; i++) measures.record('render', 0.01)
  expect(sent).toHaveLength(1)
  expect(sent[0]![1].measures).toHaveLength(100)
  expect(sent[0]![1].measures[0]).toEqual({ measure: 'interactive', seconds: 60 })
})

test('stop sends what waits, those that come after it leave together once, and a failed request is dropped', async () => {
  const { measures, sent } = sender(() => Promise.reject(new Error('offline')))
  measures.record('remoteRender', 0.3)
  measures.stop()
  expect(sent).toEqual([['/v1/pages/p1/measures', { measures: [{ measure: 'remoteRender', seconds: 0.3 }] }]])
  measures.record('ack', 0.2)
  measures.record('ack', 0.3)
  vi.advanceTimersByTime(1000)
  expect(sent.slice(1)).toEqual([['/v1/pages/p1/measures', { measures: [{ measure: 'ack', seconds: 0.2 }, { measure: 'ack', seconds: 0.3 }] }]])
  vi.advanceTimersByTime(5000)
  expect(sent).toHaveLength(2)
  await vi.runAllTimersAsync()
})

test('flush sends what waits at once', () => {
  const { measures, sent } = sender()
  measures.record('render', 0.01)
  measures.flush()
  expect(sent).toHaveLength(1)
})
