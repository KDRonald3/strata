import { globSync, readFileSync } from 'node:fs'
import { parseSync, Visitor, type ESTree, type Plugin } from 'vite'

// Phosphor ships every icon as a Map of six complete SVG drawings. Keep the
// original React components, refs and attributes, only dropping unused paths.
function recordWeight(used: Set<string>, node: ESTree.Node | null) {
  if (node?.type === 'JSXExpressionContainer') recordWeight(used, node.expression)
  else if (node?.type === 'ConditionalExpression') {
    recordWeight(used, node.consequent)
    recordWeight(used, node.alternate)
  } else if (node?.type === 'Literal' && typeof node.value === 'string') used.add(node.value)
  else used.add('*') // Unknown weight (e.g. a passed prop) needs every drawing.
}

function iconUsage(root: string) {
  const icons = new Map<string, Set<string>>()
  for (const file of globSync('src/**/*.tsx', { cwd: root, withFileTypes: true })) {
    const source = readFileSync(file.parentPath + '/' + file.name, 'utf8')
    if (!source.includes('@phosphor-icons/react')) continue
    const imports = new Map<string, Set<string>>()
    new Visitor({
      ImportDeclaration(node) {
        if (node.source.value !== '@phosphor-icons/react') return
        for (const spec of node.specifiers) {
          if (spec.type !== 'ImportSpecifier' || spec.imported.type !== 'Identifier') continue
          const name = spec.imported.name.replace(/Icon$/, '')
          const used = icons.get(name) ?? new Set(['regular'])
          icons.set(name, used)
          imports.set(spec.local.name, used)
        }
      },
      JSXOpeningElement(node) {
        if (node.name.type !== 'JSXIdentifier') return
        const direct = imports.get(node.name.name)
        for (const attr of node.attributes) {
          if (attr.type === 'JSXSpreadAttribute') direct?.add('*')
          else if (attr.name.name === 'weight') {
            // For a dynamic component like the tool selected from the dock,
            // conservatively retain that variant on every icon in its file.
            if (direct) recordWeight(direct, attr.value)
            else for (const used of imports.values()) recordWeight(used, attr.value)
          }
        }
      },
    }).visit(parseSync(file.name, source).program)
  }
  return icons
}

const definition = /\/node_modules\/@phosphor-icons\/react\/dist\/defs\/(\w+)\.es\.js$/
export function iconWeights(): Plugin {
  let icons: ReturnType<typeof iconUsage>
  return {
    name: 'strata-icon-weights',
    apply: 'build',
    configResolved(config) {
      icons = iconUsage(config.root)
    },
    transform: {
      filter: { id: definition },
      handler(source, id) {
        const used = icons.get(definition.exec(id)![1])
        if (!used || used.has('*')) return
        // If the library changes its definition format, use it unmodified.
        const decl = parseSync(id, source).program.body.find((node) => node.type === 'VariableDeclaration')
        const map = decl?.declarations[0]?.init
        if (map?.type !== 'NewExpression' || map.callee.type !== 'Identifier' || map.callee.name !== 'Map')
          return
        const entries = map.arguments[0]
        if (entries?.type !== 'ArrayExpression') return
        const keep = []
        for (const entry of entries.elements) {
          if (entry?.type !== 'ArrayExpression') return
          const key = entry.elements[0]
          if (key?.type !== 'Literal' || typeof key.value !== 'string') return
          if (used.has(key.value)) keep.push(source.slice(entry.start, entry.end))
        }
        if (keep.length !== used.size) return
        return source.slice(0, entries.start) + '[' + keep.join(',') + ']' + source.slice(entries.end)
      },
    },
  }
}
