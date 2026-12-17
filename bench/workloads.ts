import { getAllByRole } from '@testing-library/dom';
import { closeWindow, createWindow } from 'chamdom';
import { Window } from 'happy-dom';
import { JSDOM } from 'jsdom';
import { parseHTML } from 'linkedom';
import { do_not_optimize } from 'mitata';

import { article, table } from './fixtures';
import type { Parse, Workload } from './types';

export type { Parse, Workload } from './types';

let chamdomWindow: ReturnType<typeof createWindow> | undefined;

export const libraries: [string, Parse][] = [
  [
    'chamdom',
    (html) => {
      if (chamdomWindow !== undefined) {
        closeWindow(chamdomWindow);
      }
      chamdomWindow = createWindow({ html });
      return chamdomWindow.document;
    },
  ],
  ['linkedom', (html) => parseHTML(html).document],
  [
    'happy-dom',
    (html) => {
      const window = new Window();
      window.document.write(html);
      return window.document as unknown as Document;
    },
  ],
  ['jsdom', (html) => new JSDOM(html).window.document],
];

const ARTICLE = article(50_000);
const TABLE = table(2000);

export const workloads: Workload[] = [];

const workload = (name: string, body: Workload['body'], skip: string[] = []): void => {
  workloads.push({ name, body, skip });
};

workload(`parse ${(ARTICLE.length / 1024).toFixed(0)} KB article`, function* (parse) {
  yield () => do_not_optimize(parse(ARTICLE));
});

workload('parse 2000-row table', function* (parse) {
  yield () => do_not_optimize(parse(TABLE));
});

workload('serialize article (outerHTML)', function* (parse) {
  const document = parse(ARTICLE);
  yield () => do_not_optimize(document.documentElement.outerHTML);
});

workload("querySelectorAll('a')", function* (parse) {
  const document = parse(ARTICLE);
  yield () => do_not_optimize(document.querySelectorAll('a'));
});

workload("querySelectorAll('[role~=listitem]')", function* (parse) {
  const document = parse(ARTICLE);
  yield () => do_not_optimize(document.querySelectorAll('[role~=listitem]'));
});

workload("querySelectorAll('li:nth-child(2n+1)')", function* (parse) {
  const document = parse(ARTICLE);
  yield () => do_not_optimize(document.querySelectorAll('li:nth-child(2n+1)'));
});

workload("querySelector('#section-20 .button--primary') x100", function* (parse) {
  const document = parse(ARTICLE);
  yield () => {
    let found = 0;
    for (let i = 0; i < 100; i++) {
      found += document.querySelector('#section-20 .button--primary') === null ? 0 : 1;
    }
    return do_not_optimize(found);
  };
});

workload("getAllByRole(body, 'button')", function* (parse) {
  const document = parse(ARTICLE);
  yield () => do_not_optimize(getAllByRole(document.body, 'button'));
});

workload('createElement + appendChild x1000', function* (parse) {
  const document = parse(ARTICLE);
  yield {
    [0]: () => document.createElement('div'),
    bench(parent: HTMLElement) {
      for (let i = 0; i < 1000; i++) {
        parent.appendChild(document.createElement('span'));
      }
    },
  };
});

workload('remove 3714 divs', function* (parse) {
  const document = parse(ARTICLE);
  yield {
    [0]: () => {
      const parent = document.createElement('div');
      for (let i = 0; i < 3714; i++) {
        parent.appendChild(document.createElement('div'));
      }
      return parent;
    },
    bench(parent: HTMLElement) {
      for (let child = parent.firstChild; child !== null; child = parent.firstChild) {
        child.remove();
      }
    },
  };
});

workload('attribute, class and style changes x1000', function* (parse) {
  const document = parse(ARTICLE);
  const elements = Array.from({ length: 1000 }, () => document.createElement('div'));
  yield () => {
    for (let i = 0; i < elements.length; i++) {
      const element = elements[i];
      element.setAttribute('data-index', 'x');
      element.classList.add('active');
      element.classList.remove('active');
      element.style.color = 'red';
    }
  };
});

workload('MutationObserver over 1000 appends', function* (parse) {
  const document = parse(ARTICLE);
  const MutationObserver = document.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  yield async () => {
    const parent = document.createElement('div');
    let records = 0;
    const observer = new MutationObserver((batch) => {
      records += batch.length;
    });
    observer.observe(parent, { childList: true, subtree: true });
    for (let i = 0; i < 1000; i++) {
      parent.appendChild(document.createElement('span'));
    }
    await Promise.resolve();
    observer.disconnect();
    return do_not_optimize(records);
  };
});

workload('walk article with childNodes', function* (parse) {
  const document = parse(ARTICLE);
  const walk = (node: Node): number => {
    let count = 1;
    const children = node.childNodes;
    for (let i = 0; i < children.length; i++) {
      count += walk(children[i]);
    }
    return count;
  };
  yield () => do_not_optimize(walk(document.documentElement));
});

workload('body.textContent', function* (parse) {
  const document = parse(ARTICLE);
  yield () => do_not_optimize(document.body.textContent);
});

workload('dispatch bubbling click x1000', function* (parse) {
  const document = parse(ARTICLE);
  const target = document.querySelector('#section-10 .button--primary') as HTMLElement;
  let calls = 0;
  for (let node: Element | null = target; node !== null; node = node.parentElement) {
    node.addEventListener('click', () => calls++);
  }
  const Event = document.defaultView?.Event ?? globalThis.Event;
  yield () => {
    for (let i = 0; i < 1000; i++) {
      target.dispatchEvent(new Event('click', { bubbles: true }));
    }
    return do_not_optimize(calls);
  };
});

workload('element.id getter x1M', function* (parse) {
  const document = parse(ARTICLE);
  const element = document.querySelector('#section-5') as HTMLElement;
  yield () => {
    let length = 0;
    for (let i = 0; i < 1_000_000; i++) {
      length += element.id.length;
    }
    return do_not_optimize(length);
  };
});

workload('firstChild x1M', function* (parse) {
  const document = parse(ARTICLE);
  const element = document.querySelector('#section-5') as HTMLElement;
  yield () => {
    let found = 0;
    for (let i = 0; i < 1_000_000; i++) {
      found += element.firstChild === null ? 0 : 1;
    }
    return do_not_optimize(found);
  };
});

workload("getAttribute('class') x1M", function* (parse) {
  const document = parse(ARTICLE);
  const element = document.querySelector('#section-5') as HTMLElement;
  yield () => {
    let length = 0;
    for (let i = 0; i < 1_000_000; i++) {
      length += element.getAttribute('class')?.length ?? 0;
    }
    return do_not_optimize(length);
  };
});

const STYLED = ARTICLE.replace(
  '</head>',
  '<style>.card { padding: 8px; border: 1px solid } .button { display: inline-block; padding: 4px 8px } .tag:nth-child(odd) { color: rgb(0, 0, 255) } .card--3 .lead { display: none }</style></head>',
);

workload(
  'getComputedStyle(li).color for every li',
  function* (parse) {
    const document = parse(STYLED);
    const view = document.defaultView!;
    const items = Array.from(document.querySelectorAll('li'));
    yield () => {
      let length = 0;
      for (const item of items) {
        length += view.getComputedStyle(item).color.length;
      }
      return do_not_optimize(length);
    };
  },
  ['linkedom'],
);

workload(
  'toggle class + getComputedStyle x100',
  function* (parse) {
    const document = parse(STYLED);
    const view = document.defaultView!;
    const section = document.getElementById('section-7')!;
    const lead = section.querySelector('.lead')!;
    yield () => {
      let hidden = 0;
      for (let i = 0; i < 100; i++) {
        section.classList.toggle('card--3');
        hidden += view.getComputedStyle(lead).display === 'none' ? 1 : 0;
      }
      return do_not_optimize(hidden);
    };
  },
  ['linkedom'],
);

workload('getBoundingClientRect for every button', function* (parse) {
  const document = parse(STYLED);
  const buttons = Array.from(document.querySelectorAll('button'));
  yield () => {
    let width = 0;
    for (const button of buttons) {
      width += button.getBoundingClientRect().width;
    }
    return do_not_optimize(width);
  };
});

workload('set paragraph text + offsetHeight x100', function* (parse) {
  const document = parse(STYLED);
  const paragraphs = Array.from(document.querySelectorAll('p'));
  const last = document.body.lastElementChild as HTMLElement;
  yield () => {
    let height = 0;
    for (let i = 0; i < 100; i++) {
      paragraphs[(i * 7) % paragraphs.length].textContent = `paragraph ${i}`;
      height += last.offsetHeight;
    }
    return do_not_optimize(height);
  };
});

workload('style.cssText write + read x1000', function* (parse) {
  const document = parse(ARTICLE);
  const element = document.createElement('div');
  yield () => {
    let length = 0;
    for (let i = 0; i < 1000; i++) {
      element.style.cssText = `color: red; margin: ${i}px 2px; display: flex`;
      length += element.style.cssText.length;
    }
    return do_not_optimize(length);
  };
});
