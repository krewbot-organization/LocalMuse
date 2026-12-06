// Markdown imported as text (the manual): `import page from "./x.md" with { type: "text" }`.
declare module "*.md" {
  const text: string;
  export default text;
}
