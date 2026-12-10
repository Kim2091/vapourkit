import { describe, expect, it } from 'vitest';
import { stripBom } from './textFile';

describe('stripBom', () => {
  it('removes one leading UTF-8 byte order mark and nothing else', () => {
    expect(stripBom('﻿{"a":1}')).toBe('{"a":1}');
    expect(stripBom('{"a":1}')).toBe('{"a":1}');
    expect(stripBom('')).toBe('');
    expect(stripBom('a﻿')).toBe('a﻿');
    expect(JSON.parse(stripBom('﻿[1]'))).toEqual([1]);
  });
});
