// Element helpers shared by app.js and edit-panel.js.
// Text is always written with textContent, never as markup.

const SVG_NS = 'http://www.w3.org/2000/svg'
// Icons are symbols inlined in index.html (a copy of icons/sprite.svg).
export const ICON = '#icon-'

export const $ = (id) => document.getElementById(id)
export const number = (value) => value.toLocaleString('en-US')

/**
 * Say that a button has nothing to do now. It keeps its place in the tab order,
 * because a focused button that becomes `disabled` drops the focus to the page.
 */
export function setAvailable(button, available) {
  if (available) button.removeAttribute('aria-disabled')
  else button.setAttribute('aria-disabled', 'true')
}

export const isAvailable = (button) => button.getAttribute('aria-disabled') !== 'true'

function setAttributes(node, attributes) {
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === null || value === false) continue
    if (name === 'text') node.textContent = value
    else node.setAttribute(name, value === true ? '' : String(value))
  }
}

export function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag)
  setAttributes(node, attributes)
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    node.append(child)
  }
  return node
}

export function svg(tag, attributes = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag)
  setAttributes(node, attributes)
  for (const child of children) if (child) node.append(child)
  return node
}

export function icon(name, className = 'icon') {
  return svg('svg', { class: className, 'aria-hidden': 'true', focusable: 'false' }, svg('use', { href: `${ICON}${name}` }))
}

export function statusChip(key, label, iconName) {
  return el('span', { class: `status status--${key}` }, icon(iconName), el('span', { text: label }))
}

export function replace(node, ...children) {
  node.replaceChildren(...children.filter((child) => child !== null && child !== undefined && child !== false))
}
