import { describe, it, expect } from 'vitest';
import { loadEnv } from '../../src/server/env.js';

describe('loadEnv', () => {
  const validEnv = {
    PANEL_MASTER_KEY: Buffer.from('a'.repeat(32)).toString('base64'),
    PANEL_ADMIN_USERNAME: 'admin',
    PANEL_ADMIN_PASSWORD: 'correct-horse-battery-staple',
  };

  it('accepts valid env', () => {
    const original = { ...process.env };
    Object.assign(process.env, validEnv);
    try {
      const env = loadEnv();
      expect(env.PANEL_ADMIN_USERNAME).toBe('admin');
      expect(env.PANEL_TRUST_PROXY).toBe(true);
      expect(env.PORT).toBe(3000);
    } finally {
      process.env = original;
    }
  });

  it('rejects missing PANEL_MASTER_KEY', () => {
    const original = { ...process.env };
    delete process.env.PANEL_MASTER_KEY;
    Object.assign(process.env, {
      PANEL_ADMIN_USERNAME: 'admin',
      PANEL_ADMIN_PASSWORD: 'correct-horse-battery-staple',
    });
    try {
      expect(() => loadEnv()).toThrow();
    } finally {
      process.env = original;
    }
  });

  it('rejects master key under 32 bytes', () => {
    const original = { ...process.env };
    Object.assign(process.env, {
      ...validEnv,
      PANEL_MASTER_KEY: Buffer.from('short').toString('base64'),
    });
    try {
      expect(() => loadEnv()).toThrow(/32 bytes/);
    } finally {
      process.env = original;
    }
  });

  it('rejects password under 12 chars', () => {
    const original = { ...process.env };
    Object.assign(process.env, {
      ...validEnv,
      PANEL_ADMIN_PASSWORD: 'short',
    });
    try {
      expect(() => loadEnv()).toThrow(/12 characters/);
    } finally {
      process.env = original;
    }
  });

  it('rejects weak password from built-in list', () => {
    const original = { ...process.env };
    Object.assign(process.env, {
      ...validEnv,
      PANEL_ADMIN_PASSWORD: 'password123456',
    });
    try {
      expect(() => loadEnv()).toThrow(/weak/);
    } finally {
      process.env = original;
    }
  });

  it('parses PANEL_TRUST_PROXY=false', () => {
    const original = { ...process.env };
    Object.assign(process.env, { ...validEnv, PANEL_TRUST_PROXY: 'false' });
    try {
      const env = loadEnv();
      expect(env.PANEL_TRUST_PROXY).toBe(false);
    } finally {
      process.env = original;
    }
  });

  /**
   * `PANEL_UPLOAD_MAX_BYTES` (docs/FILES.md §5).
   *
   * Run through `loadEnv` rather than a parser of its own, because the properties worth
   * pinning are the ones an operator sees: an unset variable still yields a number, an
   * empty one yields the default rather than `Number('') === 0`, a typo fails boot naming
   * the variable, and both ends of the range clamp instead of rejecting.
   */
  describe('PANEL_UPLOAD_MAX_BYTES', () => {
    /** `loadEnv` with this one variable set (or, with `value`, cleared) to `value`. */
    function uploadBytes(value: string | undefined): number {
      const original = { ...process.env };
      Object.assign(process.env, validEnv);
      if (value === undefined) delete process.env.PANEL_UPLOAD_MAX_BYTES;
      else process.env.PANEL_UPLOAD_MAX_BYTES = value;
      try {
        return loadEnv().PANEL_UPLOAD_MAX_BYTES;
      } finally {
        process.env = original;
      }
    }

    it('defaults to 100 MiB when unset', () => {
      expect(uploadBytes(undefined)).toBe(104857600);
    });

    it('treats empty and whitespace as unset, not as zero', () => {
      expect(uploadBytes('')).toBe(104857600);
      expect(uploadBytes('   ')).toBe(104857600);
    });

    it('accepts a whole byte count', () => {
      expect(uploadBytes('67108864')).toBe(67108864);
      expect(uploadBytes(' 4194304 ')).toBe(4194304);
    });

    it('clamps to the 1 MiB floor and the 2 GiB ceiling', () => {
      expect(uploadBytes('4096')).toBe(1048576);
      expect(uploadBytes('1')).toBe(1048576);
      expect(uploadBytes('2147483648')).toBe(2147483648);
      expect(uploadBytes('4294967296')).toBe(2147483648);
    });

    it('fails boot on a non-integer, naming the variable', () => {
      expect(() => uploadBytes('1.5')).toThrow(/PANEL_UPLOAD_MAX_BYTES/);
      expect(() => uploadBytes('abc')).toThrow(/PANEL_UPLOAD_MAX_BYTES/);
      expect(() => uploadBytes('100mb')).toThrow(/whole number of bytes/);
    });
  });
});
