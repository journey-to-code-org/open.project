import { useMemo, type ReactNode } from "react";
import { type Align, type Block, type Inline, type ListItem, parseMarkdown, safeHref } from "./parse";
import "./markdown.css";

/**
 * GitHub prose (issue, pull request, discussion and comment bodies) as GitHub renders it. The source is parsed
 * into data and built into React elements, so raw HTML stays text and nothing is set as HTML (rule 23). Links
 * open in a new tab with noopener and noreferrer.
 */
export function Markdown({ text, empty }: { text: string; empty?: string }) {
  // Parsed once per text, so a re-render with the same text does not parse it again.
  const blocks = useMemo(() => (text.trim() ? parseMarkdown(text) : []), [text]);
  if (!text.trim()) return <p className="muted">{empty ?? "No description."}</p>;
  return <div className="md">{blocksOf(blocks)}</div>;
}

function blocksOf(list: Block[]): ReactNode[] {
  return list.map((block, index) => <BlockView key={index} block={block} />);
}

function BlockView({ block }: { block: Block }) {
  switch (block.type) {
    case "paragraph":
      return <p>{inlinesOf(block.children)}</p>;
    case "heading": {
      const Tag = `h${block.level}` as const;
      return <Tag>{inlinesOf(block.children)}</Tag>;
    }
    case "code":
      return (
        <pre>
          <code className={block.language ? `language-${block.language}` : undefined}>{block.text}</code>
        </pre>
      );
    case "quote":
      return <blockquote>{blocksOf(block.children)}</blockquote>;
    case "list":
      if (block.ordered) {
        return <ol start={block.start === 1 ? undefined : block.start}>{block.items.map((item, index) => <ItemView key={index} item={item} />)}</ol>;
      }
      return <ul>{block.items.map((item, index) => <ItemView key={index} item={item} />)}</ul>;
    case "table":
      return <TableView block={block} />;
    case "rule":
      return <hr />;
  }
}

function ItemView({ item }: { item: ListItem }) {
  if (item.checked === null) return <li>{blocksOf(item.children)}</li>;
  const box = <input type="checkbox" disabled checked={item.checked} />;
  const [first, ...rest] = item.children;
  // The checkbox and its task text share a label, so the text is the checkbox's accessible name.
  if (first?.type === "paragraph") {
    return (
      <li className="md-task">
        <p>
          <label>
            {box} {inlinesOf(first.children)}
          </label>
        </p>
        {blocksOf(rest)}
      </li>
    );
  }
  // A task with no text has no name to read, so its state is spoken instead (the words are hidden on screen).
  return (
    <li className="md-task">
      <label>
        {box}
        <span className="sr-only">{item.checked ? "Done" : "Not done"}</span>
      </label>
      {blocksOf(item.children)}
    </li>
  );
}

function TableView({ block }: { block: Extract<Block, { type: "table" }> }) {
  return (
    <div className="md-table">
      <table>
        <thead>
          <tr>
            {block.head.map((cell, k) => (
              <th key={k} scope="col" style={alignStyle(block.align[k])}>
                {inlinesOf(cell)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row, r) => (
            <tr key={r}>
              {row.map((cell, k) => (
                <td key={k} style={alignStyle(block.align[k])}>
                  {inlinesOf(cell)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function alignStyle(align: Align | undefined): { textAlign: "left" | "center" | "right" } | undefined {
  return align ? { textAlign: align } : undefined;
}

function inlinesOf(nodes: Inline[]): ReactNode[] {
  return nodes.map((node, index) => <InlineView key={index} node={node} />);
}

function InlineView({ node }: { node: Inline }) {
  switch (node.type) {
    case "text":
      return <>{node.value}</>;
    case "code":
      return <code>{node.value}</code>;
    case "break":
      return <br />;
    case "strong":
      return <strong>{inlinesOf(node.children)}</strong>;
    case "emphasis":
      return <em>{inlinesOf(node.children)}</em>;
    case "strike":
      return <del>{inlinesOf(node.children)}</del>;
    case "link": {
      // The parser only keeps safe links; the check here is a second guard on the href.
      const href = safeHref(node.href);
      if (!href) return <>{inlinesOf(node.children)}</>;
      return (
        <a href={href} target="_blank" rel="noopener noreferrer">
          {inlinesOf(node.children)}
        </a>
      );
    }
  }
}
