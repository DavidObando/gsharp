import {useEffect, useRef, type ComponentProps, type ReactNode} from 'react';
import Components from '@theme-original/MDXComponents';
import type {MDXComponentsObject} from '@theme/MDXComponents';
import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

function Table({children, ...props}: ComponentProps<'table'>) {
  const ref = useRef<HTMLTableElement>(null);
  useEffect(() => {
    const table = ref.current;
    if (!table || props.tabIndex !== undefined) return;
    const update = () => {
      if (table.scrollWidth > table.clientWidth || table.scrollHeight > table.clientHeight) {
        table.tabIndex = 0;
      } else {
        table.removeAttribute('tabindex');
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(table);
    return () => observer.disconnect();
  }, [props.tabIndex]);
  return <table {...props} ref={ref}>{children}</table>;
}

function DocCards({children}: {children: ReactNode}) {
  return <div className="gs-doc-cards">{children}</div>;
}

function DocCard({eyebrow, children}: {eyebrow?: string; children: ReactNode}) {
  return (
    <div className="gs-doc-card">
      {eyebrow && <span className="gs-doc-card-eyebrow">{eyebrow}</span>}
      {children}
    </div>
  );
}

function CodeOutput({label = 'Expected output', children}: {label?: string; children: ReactNode}) {
  return (
    <div className="gs-code-output">
      <span className="gs-code-output-label">{label}</span>
      {children}
    </div>
  );
}

// Preserve search-token boundaries in minified tables: GS0154 + Error must not become GS0154Error.
const components: MDXComponentsObject = {
  ...Components,
  Tabs,
  TabItem,
  DocCards,
  DocCard,
  CodeOutput,
  table: Table,
  td: ({children, ...props}: ComponentProps<'td'>) => (
    <td
      {...props}
      data-pagefind-weight={
        typeof children === 'string' && /^GS\d{4}$/.test(children) ? '10' : undefined
      }>
      {children}
      {'\u00a0'}
    </td>
  ),
  th: ({children, ...props}: ComponentProps<'th'>) => (
    <th {...props}>
      {children}
      {'\u00a0'}
    </th>
  ),
};

export default components;
