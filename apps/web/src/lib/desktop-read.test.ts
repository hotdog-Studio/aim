import { describe, expect, it } from 'vitest';
import { READ_PARAM, clickedEntry, withoutClickedEntry } from './desktop-read.ts';

describe('clickedEntry', () => {
  it('reads the id the shell names', () => {
    expect(clickedEntry(`?${READ_PARAM}=12`)).toBe(12);
    expect(clickedEntry(`?show=all&${READ_PARAM}=7&page=2`)).toBe(7);
    expect(clickedEntry(`?${READ_PARAM}=999999999999999`)).toBe(999_999_999_999_999);
  });

  it.each([
    ['no word', '?show=all'],
    ['no search at all', ''],
    ['an empty value', `?${READ_PARAM}=`],
    ['a word with no value', `?${READ_PARAM}`],
    ['zero', `?${READ_PARAM}=0`],
    ['a negative number', `?${READ_PARAM}=-3`],
    ['a fraction', `?${READ_PARAM}=1.5`],
    ['an exponent', `?${READ_PARAM}=1e3`],
    ['a number with a sign', `?${READ_PARAM}=%2B3`],
    ['a zero in front', `?${READ_PARAM}=012`],
    ['a space', `?${READ_PARAM}=%203`],
    ['text', `?${READ_PARAM}=abc`],
    ['a list', `?${READ_PARAM}=1,2`],
    ['more than 15 digits', `?${READ_PARAM}=1234567890123456`],
    ['the word given twice', `?${READ_PARAM}=1&${READ_PARAM}=2`],
  ])('names no entry for %s', (_name, search) => {
    expect(clickedEntry(search)).toBeUndefined();
  });
});

describe('withoutClickedEntry', () => {
  it('takes the word out and keeps the rest of the address', () => {
    expect(withoutClickedEntry({ pathname: '/jobs/3', search: `?${READ_PARAM}=3`, hash: '' })).toBe('/jobs/3');
    expect(withoutClickedEntry({ pathname: '/notifications', search: `?show=all&${READ_PARAM}=3&page=2`, hash: '#top' })).toBe('/notifications?show=all&page=2#top');
    expect(withoutClickedEntry({ pathname: '/settings', search: `?${READ_PARAM}=4`, hash: '#other-devices' })).toBe('/settings#other-devices');
  });

  it('takes out the word whatever it says, and every copy of it', () => {
    expect(withoutClickedEntry({ pathname: '/', search: `?${READ_PARAM}=abc&${READ_PARAM}=2`, hash: '' })).toBe('/');
  });

  it('is undefined for an address without the word', () => {
    expect(withoutClickedEntry({ pathname: '/jobs', search: '?show=all', hash: '' })).toBeUndefined();
  });
});
