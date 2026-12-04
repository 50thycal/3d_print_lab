export const defaultModelColor = '#bedb59';

export function readModelColor(value) {
  return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value) ? value.toLowerCase() : undefined;
}
