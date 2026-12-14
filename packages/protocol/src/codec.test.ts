import { describe, expect, test } from 'vitest';
import { parseSseMessages } from './codec.ts';

const body = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });

const collect = async <A>(iterable: AsyncIterable<A>) => {
  const out: A[] = [];
  for await (const item of iterable) out.push(item);
  return out;
};

describe('parseSseMessages', () => {
  test('keeps event and id, skips heartbeats, and joins split chunks and data lines', async () => {
    const messages = await collect(
      parseSseMessages(
        body(
          ': keep-alive\n\nid: 7\nevent: com.github.x\nda',
          'ta: {"a":1}\r\n\ndata: one\ndata: two\n\n: keep-alive\n\n',
        ),
      ),
    );
    expect(messages).toEqual([{ id: '7', event: 'com.github.x', data: '{"a":1}' }, { data: 'one\ntwo' }]);
  });

  test('yields a last message the body ends without a blank line after', async () => {
    expect(await collect(parseSseMessages(body('event: end\ndata: {}')))).toEqual([{ event: 'end', data: '{}' }]);
  });
});
