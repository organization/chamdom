const WORDS = [
  'lorem',
  'ipsum',
  'dolor',
  'sit',
  'amet',
  'consectetur',
  'adipiscing',
  'elit',
  'sed',
  'eiusmod',
  'tempor',
  'incididunt',
  'labore',
  'magna',
  'aliqua',
  'veniam',
  'quis',
  'nostrud',
  'exercitation',
  'ullamco',
];

const words = (count: number, seed: number): string =>
  Array.from({ length: count }, (_, index) => WORDS[(seed * 7 + index * 13) % WORDS.length]).join(' ');

const section = (index: number): string => `
<section id="section-${index}" class="card card--${index % 4}" data-index="${index}">
  <h2 class="card__title">${words(4, index)}</h2>
  <p class="lead">${words(28, index + 1)} <a href="/articles/${index}" class="link">${words(3, index + 2)}</a> &amp; ${words(12, index + 3)}.</p>
  <ul class="tags">
    ${Array.from({ length: 4 }, (_, tag) => `<li class="tag" role="listitem"><span>${words(1, index + tag)}</span></li>`).join('\n    ')}
  </ul>
  <p>${words(40, index + 4)} <strong>${words(2, index + 5)}</strong> ${words(20, index + 6)} <em>${words(3, index + 7)}</em>.</p>
  <form class="actions" aria-label="${words(2, index)}">
    <label for="input-${index}">${words(2, index + 8)}</label>
    <input id="input-${index}" name="q${index}" type="text" placeholder="${words(2, index + 9)}">
    <button type="submit" class="button button--primary">${words(1, index + 10)}</button>
    <button type="button" class="button" aria-pressed="false">${words(1, index + 11)}</button>
  </form>
</section>`;

export const article = (bytes: number): string => {
  const sections: string[] = [];
  let length = 0;
  for (let index = 0; length < bytes; index++) {
    const html = section(index);
    sections.push(html);
    length += html.length;
  }
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${words(5, 1)}</title></head>
<body>
<header class="site-header"><nav aria-label="primary"><a href="/">${words(1, 2)}</a> <a href="/about">${words(1, 3)}</a></nav></header>
<main id="main">${sections.join('')}</main>
<footer class="site-footer"><p>${words(10, 4)}</p></footer>
</body>
</html>`;
};

export const table = (rows: number): string => {
  const body = Array.from(
    { length: rows },
    (_, row) =>
      `<tr id="row-${row}" class="${row % 2 === 0 ? 'even' : 'odd'}"><td>${row}</td><td>${words(2, row)}</td><td class="number">${(row * 37) % 1000}</td><td><a href="/items/${row}">${words(1, row + 1)}</a></td><td><button type="button">${words(1, row + 2)}</button></td></tr>`,
  ).join('\n');
  return `<!doctype html><html><head><title>table</title></head><body><table id="data"><thead><tr><th>id</th><th>name</th><th>value</th><th>link</th><th>action</th></tr></thead><tbody>
${body}
</tbody></table></body></html>`;
};
