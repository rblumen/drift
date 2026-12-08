import { describe, it, expect } from 'vitest';
import {
  buildNewAccount, institutionForFormat, suggestAccountType, INSTITUTIONS,
} from './newAccount';

describe('suggestAccountType (issue #354)', () => {
  it.each([
    ['Fidelity Roth IRA', 'ROTH_IRA'],
    ['Fidelity Traditional IRA', 'TRADITIONAL_IRA'],
    ['Roth_Contributory_IRA ...001', 'ROTH_IRA'],
    ['Rollover IRA', 'TRADITIONAL_IRA'],
    ['SEP-IRA', 'TRADITIONAL_IRA'],
    ['Acme Corp 401(k) Plan', 'FOUR_OH_ONE_K'],
    ['Roth 401k', 'FOUR_OH_ONE_K'],
    ['403(b) Retirement', 'FOUR_OH_ONE_K'],
    ['Health Savings Account', 'HSA'],
    ['HSA', 'HSA'],
    ['529 College Savings', 'FIVE_TWENTY_NINE'],
    ['Individual Brokerage -####', 'TAXABLE'],
    ['Individual - TOD', 'TAXABLE'],
    ['Joint WROS', 'TAXABLE'],
  ] as const)('%s → %s', (name, type) => {
    expect(suggestAccountType(name)).toBe(type);
  });

  it.each(['', null, undefined, '12345678', 'My account', 'Miranda'])('gives no suggestion for %j', name => {
    expect(suggestAccountType(name)).toBeNull();
  });
});

describe('institutionForFormat', () => {
  it('maps every import format onto an institution the account form offers', () => {
    for (const f of ['schwab', 'fidelity', 'vanguard', 'etrade', 'merrill', 'empower']) {
      expect(INSTITUTIONS).toContain(institutionForFormat(f));
    }
    expect(institutionForFormat('unknown')).toBe('Other');
  });
});

describe('buildNewAccount', () => {
  it('trims the name and adds nothing else for most types', () => {
    expect(buildNewAccount({ id: 'x', name: '  Roth  ', institution: 'Fidelity', type: 'ROTH_IRA' }))
      .toEqual({ id: 'x', name: 'Roth', institution: 'Fidelity', type: 'ROTH_IRA' });
  });

  it('restricts a new 401(k) the way the Accounts form does (no alternatives)', () => {
    const a = buildNewAccount({ id: 'x', name: 'Plan', institution: 'Empower', type: 'FOUR_OH_ONE_K' });
    expect(a.allowedAssetClasses).toBeDefined();
    expect(a.allowedAssetClasses).not.toContain('ALTERNATIVES');
    expect(a.allowedAssetClasses).toContain('FIXED_INCOME');
  });
});
