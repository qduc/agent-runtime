import { describe, expect, it } from 'vitest';
import { AGENT_CHANGE_TYPES_V2, AGENT_LIVE_CHANGE_TYPES_V2, parseAgentEventEnvelopeV2 } from './index.js';

const live = (payload: unknown, sessionId = 's1') => ({
  schemaVersion: 2,
  kind: 'live',
  sessionId,
  changes: [{ type: 'text_delta', payload }],
});
const accepted = (payload: unknown) => ({
  schemaVersion: 2,
  kind: 'accepted',
  sessionId: 's1',
  seq: 4,
  occurredAt: '2026-01-01T00:00:00Z',
  changes: [{ type: 'text_delta', payload }],
});

describe('live text_delta', () => {
  it('is allowed live and still allowed accepted', () => {
    expect(AGENT_LIVE_CHANGE_TYPES_V2).toContain('text_delta');
    expect(AGENT_CHANGE_TYPES_V2).toContain('text_delta');
  });

  it('accepts a live delta with and without its optional fields, including an empty delta', () => {
    expect(parseAgentEventEnvelopeV2(live({ turnId: 't1', delta: 'Hel' }), 's1').kind).toBe('live');
    expect(parseAgentEventEnvelopeV2(live({ turnId: 't1', delta: '', messageId: 'm1', modelStep: 0 }), 's1').kind).toBe('live');
  });

  it('carries no cursor: seq, occurredAt or an id on a live envelope is refused', () => {
    expect(() => parseAgentEventEnvelopeV2({ ...live({ turnId: 't1', delta: 'x' }), seq: 1 })).toThrow();
  });

  it.each([
    ['missing turnId', { delta: 'x' }],
    ['missing delta', { turnId: 't1' }],
    ['non-string delta', { turnId: 't1', delta: 3 }],
    ['empty turnId', { turnId: '', delta: 'x' }],
    ['control characters in messageId', { turnId: 't1', delta: 'x', messageId: 'a\nb' }],
    ['fractional modelStep', { turnId: 't1', delta: 'x', modelStep: 1.5 }],
    ['unknown key', { turnId: 't1', delta: 'x', text: 'x' }],
  ])('rejects a live delta with %s', (_name, payload) => {
    expect(() => parseAgentEventEnvelopeV2(live(payload), 's1')).toThrow();
  });

  it('rejects a live delta for another session', () => {
    expect(() => parseAgentEventEnvelopeV2(live({ turnId: 't1', delta: 'x' }, 'other'), 's1')).toThrow();
  });

  it('leaves the inherited accepted text_delta payload unvalidated, as before', () => {
    expect(parseAgentEventEnvelopeV2(accepted({ turnId: 't1', delta: 'x', anything: true }), 's1').kind).toBe('accepted');
  });
});
