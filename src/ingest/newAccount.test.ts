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
    ['403(b) Retirement', 'FOUR_OH_ONE_K'],
    ['Health Savings Account', 'HSA'],
    ['HSA', 'HSA'],
    ['529 College Savings', 'FIVE_TWENTY_NINE'],
    ['Acme 529 Plan', 'FIVE_TWENTY_NINE'],
    ['Individual Brokerage -####', 'TAXABLE'],
    ['Individual - TOD', 'TAXABLE'],
    ['Joint WROS', 'TAXABLE'],
    ['Individual Retirement Account', 'TRADITIONAL_IRA'],
    ['Roth Individual Retirement Account', 'ROTH_IRA'],
    ['Inherited IRA', 'TRADITIONAL_IRA'],
    ['IRA', 'TRADITIONAL_IRA'],
    ['My IRA', 'TRADITIONAL_IRA'],
    ['Rollover Ira', 'TRADITIONAL_IRA'],
  ] as const)('%s → %s', (name, type) => {
    expect(suggestAccountType(name)).toBe(type);
  });

  // A broker's masked account number must not be read as a type (PR 381 review).
  it.each([
    ['Individual ...529', 'TAXABLE'],
    ['Roth Contributory IRA ...529', 'ROTH_IRA'],
    ['Individual XXXX0529', 'TAXABLE'],
    ['Joint Tenant ****4529', 'TAXABLE'],
    ['Brokerage (529)', 'TAXABLE'],
    ['Rollover IRA 401', 'TRADITIONAL_IRA'],
  ] as const)('ignores the account number in %s', (name, type) => {
    expect(suggestAccountType(name)).toBe(type);
  });

  it.each([
    '', null, undefined, '12345678', 'My account', 'Miranda',
    'Roth 401k', 'Roth 401(k)', 'Roth 403(b)',
    'Non-Roth after tax', 'Coverdell Education Savings', 'Education Savings Account (ESA)',
    'Ira', 'Ira Smith', "Ira's account", '...529', 'Account 529',
  ])('gives no suggestion for %j', name => {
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
