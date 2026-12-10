import * as v from 'valibot';
import { type TourEvent, TourEventSchema } from './events.ts';

export function encodeSse(event: TourEvent): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function encodeNdjson(event: TourEvent): string {
  return `${JSON.stringify(event)}\n`;
}

/** Validates one event at the trust boundary; a malformed event is a protocol bug, so it throws. */
export function parseEvent(json: unknown): TourEvent {
  return v.parse(TourEventSchema, json) as TourEvent;
}

async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        yield buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer) {
      yield buffer;
    }
  } finally {
    reader.releaseLock();
  }
}

/** One SSE message: its `event:` and `id:` fields, if any, and its `data:` lines joined. */
export interface SseMessage {
  event?: string;
  id?: string;
  data: string;
}

/** Splits an SSE body into messages; comment lines (heartbeats) and messages without data are skipped. */
export async function* parseSseMessages(stream: ReadableStream<Uint8Array>): AsyncGenerator<SseMessage> {
  let data: string[] = [];
  let event: string | undefined;
  let id: string | undefined;
  const flush = (): SseMessage | undefined => {
    const message = data.length
      ? { ...(event !== undefined ? { event } : {}), ...(id !== undefined ? { id } : {}), data: data.join('\n') }
      : undefined;
    data = [];
    event = undefined;
    id = undefined;
    return message;
  };
  for await (const line of lines(stream)) {
    if (line === '') {
      const message = flush();
      if (message) {
        yield message;
      }
      continue;
    }
    if (line.startsWith(':')) {
      continue;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'data') {
      data.push(value);
    } else if (field === 'event') {
      event = value;
    } else if (field === 'id') {
      id = value;
    }
  }
  const message = flush();
  if (message) {
    yield message;
  }
}

/**
 * Parses an SSE body into events. `fetch` streams are used instead of `EventSource`
 * because `EventSource` cannot send an `Authorization` header (needed for a remote backend).
 */
export async function* parseSseStream<E = TourEvent>(
  stream: ReadableStream<Uint8Array>,
  parse: (json: unknown) => E = parseEvent as (json: unknown) => E,
): AsyncGenerator<E> {
  for await (const message of parseSseMessages(stream)) {
    yield parse(JSON.parse(message.data));
  }
}

export async function* parseNdjsonStream(stream: ReadableStream<Uint8Array>): AsyncGenerator<TourEvent> {
  for await (const line of lines(stream)) {
    if (line.trim()) {
      yield parseEvent(JSON.parse(line));
    }
  }
}
