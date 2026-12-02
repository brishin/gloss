import { describe, expect, it } from 'vitest';
import { isTypeOfServiceBug } from './node-bugs.ts';

const errno = (syscall: string, code: string) => Object.assign(new Error(`${syscall} ${code}`), { syscall, code });

describe('isTypeOfServiceBug', () => {
  it('matches only EINVAL from setTypeOfService', () => {
    expect(isTypeOfServiceBug(errno('setTypeOfService', 'EINVAL'))).toBe(true);
    expect(isTypeOfServiceBug(errno('setTypeOfService', 'EBADF'))).toBe(false);
    expect(isTypeOfServiceBug(errno('connect', 'EINVAL'))).toBe(false);
    expect(isTypeOfServiceBug({ syscall: 'setTypeOfService', code: 'EINVAL' })).toBe(false);
  });
});
