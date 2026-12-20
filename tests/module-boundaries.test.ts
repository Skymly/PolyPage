// @ts-nocheck
/**
 * M-57: content does not import providers/; openai-compatible does not
 * import ocr/; SW header matches ADR-0002 (OCR 往返 cache, not 翻译管线 cache).
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

function src(rel: string): string {
  return readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
}

function importsOutsideLayer(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const forbidden = file.startsWith('src/content/') ? 'providers' : 'ocr';
  const errors = [];
  function literal(expr) {
    if (expr && ts.isStringLiteralLike(expr)) return expr.text;
    if (expr && ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = literal(expr.left), right = literal(expr.right);
      if (left != null && right != null) return left + right;
    }
  }
  function visit(node) {
    const target = ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
      ? node.moduleSpecifier
      : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
        ? node.arguments[0]
        : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined;
    const name = literal(target);
    if (name) {
      const rel = name.startsWith('.') ? path.posix.join(path.posix.dirname(file), name) : name;
      if (rel.startsWith(`src/${forbidden}/`) || rel === `src/${forbidden}`) errors.push(`${file} -> ${name}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return errors;
}

describe('M-57 import direction', () => {
  it.each(['content', 'providers'])('checks all sources under %s', dir => {
    const files = readdirSync(`src/${dir}`, { recursive: true })
      .filter(f => /\.[cm]?[jt]sx?$/.test(f)).map(f => `src/${dir}/${f.replaceAll('\\','/')}`);
    expect(files.length).toBeGreaterThan(1);
    expect(files.flatMap(f => importsOutsideLayer(f, src(f)))).toEqual([]);
  });
  it.each([['content','providers'], ['providers','ocr']])('rejects violating imports in %s submodules', (dir, forbidden) => {
    const file = `src/${dir}/nested/helper.ts`;
    const dep = `../../${forbidden}/engine`;
    for (const code of [
      `import value from '${dep}'`, `import '${dep}'`, `export * from '${dep}'`,
      `export { value } from '${dep}'`, `import(\`${dep}\`)`, `import('../../${forbidden}/' + 'engine')`,
    ]) expect(importsOutsideLayer(file, code)).toEqual([`${file} -> ${dep}`]);
    expect(importsOutsideLayer(file, `import '../../shared/types'; // import '${dep}'`)).toEqual([]);
  });

  it('service-worker header does not claim OCR uses translation cache', () => {
    const header = src('src/background/service-worker.ts').slice(0, 1600);
    expect(header).not.toMatch(/all through the existing cache/i);
    expect(header).toMatch(/ADR-0002/);
  });
});
