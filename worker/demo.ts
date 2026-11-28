/**
 * Synthetic demo PINs for the seeded demo users (seed/demo.sql). Used, and shown on the login screen, only when
 * DEMO_MODE is "true". They are public on purpose: the demo shop has no real money behind it.
 */
export const DEMO_PINS: Readonly<Record<string, string>> = {
  usr_owner: '246810',
  usr_achieng: '135792',
  usr_brian: '864213',
};
