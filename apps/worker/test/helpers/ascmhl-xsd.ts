import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { validateXML } from 'xmllint-wasm';

const FIXTURES = path.join(import.meta.dirname, '..', 'fixtures', 'ascmhl');
const GEN_XSD = 'ASCMHL.xsd';
const CHAIN_XSD = 'ASCMHLDirectory__combined.xsd';

/** A vendored ASC MHL fixture (an XSD, or the upstream example) as `xmllint-wasm` takes it. */
export const fixture = async (name: string) => ({
  fileName: name,
  contents: await readFile(path.join(FIXTURES, name), 'utf8'),
});

/** The XSD errors libxml2 reports for an ASC MHL generation or chain file (empty when it validates). */
export async function xsdErrors(file: string, kind: 'generation' | 'chain'): Promise<string[]> {
  const generation = kind === 'generation';
  const result = await validateXML({
    xml: [{ fileName: path.basename(file), contents: await readFile(file, 'utf8') }],
    schema: [await fixture(generation ? GEN_XSD : CHAIN_XSD)],
    preload: generation ? [] : [await fixture(GEN_XSD), await fixture('ASCMHLDirectory.xsd')],
  });
  return result.errors.map((e) => e.message);
}
