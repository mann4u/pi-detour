// 演示用极简 BM25 排序实现（无真实项目代码）
export interface Doc {
  id: string;
  terms: string[];
}

export const DEFAULTS = {
  /** BM25 词频饱和参数 */
  k1: 1.5,
  /** BM25 文档长度归一化参数 */
  b: 0.75,
};

export function score(query: string[], doc: Doc, averageLength: number): number {
  const { k1, b } = DEFAULTS;
  let total = 0;
  for (const term of query) {
    const tf = doc.terms.filter((t) => t === term).length;
    total += (tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.terms.length) / averageLength));
  }
  return total;
}
