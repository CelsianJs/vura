/** `plural(1, 'page')` is "1 page", `plural(2, 'page')` is "2 pages". */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
