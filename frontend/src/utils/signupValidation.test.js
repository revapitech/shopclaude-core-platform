import { describe, it, expect } from 'vitest';
import { validateOwnerName, validateOwnerEmail, validatePhone, validateSignupPassword } from './signupValidation.js';

describe('validateOwnerName', () => {
  it('accepts a normal full name with spaces', () => {
    expect(validateOwnerName('Jane Doe')).toBe('');
  });
  it("accepts names with apostrophes and hyphens", () => {
    expect(validateOwnerName("O'Brien")).toBe('');
    expect(validateOwnerName('Anne-Marie')).toBe('');
  });
  it('rejects empty / whitespace-only input', () => {
    expect(validateOwnerName('')).not.toBe('');
    expect(validateOwnerName('   ')).not.toBe('');
  });
  it('rejects a single character (below minimum length)', () => {
    expect(validateOwnerName('A')).not.toBe('');
  });
  it('rejects numbers-only input', () => {
    expect(validateOwnerName('12345')).not.toBe('');
  });
  it('rejects special-character-only input', () => {
    expect(validateOwnerName('####')).not.toBe('');
    expect(validateOwnerName('!!!')).not.toBe('');
  });
});

describe('validateOwnerEmail', () => {
  it('accepts a well-formed email', () => {
    expect(validateOwnerEmail('jane@example.com')).toBe('');
  });
  it('accepts an email with leading/trailing spaces (caller trims for display; validator tolerates it)', () => {
    expect(validateOwnerEmail('  jane@example.com  ')).toBe('');
  });
  it('rejects empty input', () => {
    expect(validateOwnerEmail('')).not.toBe('');
  });
  it('rejects missing @ or domain', () => {
    expect(validateOwnerEmail('janeexample.com')).not.toBe('');
    expect(validateOwnerEmail('jane@')).not.toBe('');
    expect(validateOwnerEmail('jane@example')).not.toBe('');
  });
  it('rejects spaces inside the address', () => {
    expect(validateOwnerEmail('jane doe@example.com')).not.toBe('');
  });
});

describe('validatePhone', () => {
  it('is optional — blank passes', () => {
    expect(validatePhone('')).toBe('');
    expect(validatePhone('   ')).toBe('');
  });
  it('accepts a valid 10-digit number starting with 6-9', () => {
    expect(validatePhone('9876543210')).toBe('');
    expect(validatePhone('6000000000')).toBe('');
  });
  it('rejects numbers starting with 0-5', () => {
    expect(validatePhone('5876543210')).not.toBe('');
    expect(validatePhone('1234567890')).not.toBe('');
  });
  it('rejects fewer than 10 digits', () => {
    expect(validatePhone('98765432')).not.toBe('');
  });
  it('rejects more than 10 digits', () => {
    expect(validatePhone('987654321099')).not.toBe('');
  });
  it('rejects letters or special characters', () => {
    expect(validatePhone('98765abcde')).not.toBe('');
    expect(validatePhone('98765-4321')).not.toBe('');
  });
});

describe('validateSignupPassword', () => {
  it('accepts a password meeting all requirements', () => {
    expect(validateSignupPassword('Str0ng!Pass')).toBe('');
  });
  it('rejects empty input', () => {
    expect(validateSignupPassword('')).not.toBe('');
  });
  it('rejects passwords under 8 characters', () => {
    expect(validateSignupPassword('Sh0rt!')).not.toBe('');
  });
  it('rejects missing uppercase', () => {
    expect(validateSignupPassword('str0ng!pass')).not.toBe('');
  });
  it('rejects missing lowercase', () => {
    expect(validateSignupPassword('STR0NG!PASS')).not.toBe('');
  });
  it('rejects missing a digit', () => {
    expect(validateSignupPassword('Strong!Pass')).not.toBe('');
  });
  it('rejects missing a special character', () => {
    expect(validateSignupPassword('Str0ngPass')).not.toBe('');
  });
});
