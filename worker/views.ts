import type { ShopRow, UserRow } from './types';

export function publicUser(u: UserRow) {
  return { id: u.id, name: u.name, role: u.role };
}

export function publicShop(s: ShopRow) {
  return {
    id: s.id,
    name: s.name,
    fallback:
      s.fallback_kind && s.fallback_number
        ? {
            kind: s.fallback_kind,
            number: s.fallback_number,
            account: s.fallback_account,
          }
        : null,
    max_sale_kes: s.max_sale_kes,
    confirm_above_kes: s.confirm_above_kes,
  };
}
