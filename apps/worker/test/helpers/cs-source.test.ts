import { codeOf } from './cs-source.ts';

describe('codeOf: only the code of a C# file is left', () => {
  it('drops line and block comments and keeps the line structure', () => {
    expect(codeOf('a(); // Delete\nb(); /* Delete\nDelete */ c();')).toBe('a(); \nb(); \n c();');
  });

  it('turns a string literal into an empty one, so a name in a message is not code', () => {
    expect(codeOf('Log("Delete the file");')).toBe('Log("");');
  });

  it('is not fooled by a // inside a string: the code after the string is still code', () => {
    const code = codeOf('var url = "http://x"; SendCommand(url);');
    expect(code).toBe('var url = ""; SendCommand(url);');
    expect(code).toContain('SendCommand');
  });

  it('is not fooled by a quote character literal: it does not pair with a later quote', () => {
    const code = codeOf(`var q = '"'; Delete(x); var s = "a";`);
    expect(code).toBe(`var q = ''; Delete(x); var s = "";`);
  });

  it('reads escapes: an escaped quote and an escaped apostrophe do not end a literal', () => {
    expect(codeOf(String.raw`var a = "x\"y"; var b = '\''; Delete();`)).toBe(`var a = ""; var b = ''; Delete();`);
  });

  it('reads a verbatim string, where a doubled quote is a quote and a backslash is nothing', () => {
    expect(codeOf('var p = @"C:\\dir ""quoted"" //still string"; Delete();')).toBe('var p = ""; Delete();');
  });

  it('reads a verbatim identifier (@name) as the name, so .@Reserved3( cannot hide a call', () => {
    expect(codeOf('o.@Reserved3(); var @class = 1;')).toBe('o.Reserved3(); var class = 1;');
    expect(codeOf('o.@Reserved3();')).toMatch(/\.Reserved\d+\s*\(/);
  });

  it('reads a unicode-escaped identifier as the name it spells, so \\u0052eserved3( and \\u0044elete( cannot hide a call', () => {
    expect(codeOf(String.raw`o.Reserved3(); Delete(x); \U00000053endCommand(y);`)).toBe('o.Reserved3(); Delete(x); SendCommand(y);');
    expect(codeOf(String.raw`o.Reserved3();`)).toMatch(/\.Reserved\d+\s*\(/);
  });

  it('leaves an escape inside a string alone (it is a literal, not an identifier)', () => {
    expect(codeOf(String.raw`var s = "Delete"; var c = 'A';`)).toBe(`var s = ""; var c = '';`);
  });

  it('does not take a division or a path-like division for a comment', () => {
    expect(codeOf('var half = a / b; var c = a /b;')).toBe('var half = a / b; var c = a /b;');
  });
});
