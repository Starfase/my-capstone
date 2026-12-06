// public/js/ui.js
//
// Build 6 — one small helper for building DOM nodes.
//
// Why this file exists: the pages could each call document.createElement and
// appendChild by hand, but then every page would repeat the same ten lines, and
// sooner or later one page would "make things easy" with innerHTML. Text that
// comes from data must never be pasted in as HTML: a venue called
// `<img onerror="...">` would then run as code. So every node on this site is
// built here, with text set as text, and nothing in this project is allowed to
// build HTML from a string.
//
// el("button", { className: "buy", onClick: handler }, "Buy") creates
// <button class="buy">Buy</button> and returns the real element, ready to
// append somewhere.
//
// It touches no data, does no fetching and imports nothing.

/**
 * Create one DOM element.
 *
 * @param {string} tag - an element name such as "div", "button" or "input"
 * @param {object} [props] - properties and attributes to set (see below)
 * @param {*} [children] - a node, text, number, or an array of those (nested
 *   arrays are fine); null and undefined add nothing
 * @returns {HTMLElement} the new element
 */
export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);

  // Read the property names once. `props` may be omitted, in which case it is
  // the empty object from the default parameter.
  const keys = Object.keys(props);

  for (const key of keys) {
    const value = props[key];

    // undefined means "not given" and null means "nothing", so neither is set.
    // This is what lets a page pass { disabled: isSoldOut } without caring
    // whether the answer is true, false or missing.
    if (value === undefined || value === null) {
      continue;
    }

    // Refused, not assigned. innerHTML parses a string as HTML, which is the
    // one thing this file exists to prevent. Ignoring it means a mistake in a
    // page adds no content at all, instead of adding unsafe content.
    if (key === "innerHTML") {
      continue;
    }

    // Plain properties. These are set on the element object, not written into
    // an HTML string, so their value can never be read as markup.
    if (key === "className") {
      node.className = value;
      continue;
    }
    if (key === "textContent") {
      // textContent is always text. "<b>hi</b>" shows the characters, not bold.
      node.textContent = value;
      continue;
    }
    if (key === "id") {
      node.id = value;
      continue;
    }
    if (key === "value") {
      node.value = value;
      continue;
    }
    if (key === "href") {
      node.href = value;
      continue;
    }
    if (key === "type") {
      node.type = value;
      continue;
    }
    if (key === "name") {
      node.name = value;
      continue;
    }
    if (key === "htmlFor") {
      // In the DOM the "for" attribute of a <label> is spelled htmlFor,
      // because "for" is a reserved word in JavaScript.
      node.htmlFor = value;
      continue;
    }
    if (key === "disabled" || key === "required") {
      // The DOM keeps these as real booleans, so the value is converted like
      // any condition. Pages pass a boolean, for example
      // { disabled: seatsLeft === 0 }.
      node[key] = Boolean(value);
      continue;
    }
    if (key === "min" || key === "max" || key === "step") {
      // These live on the element as text, exactly as the HTML attribute would.
      node[key] = String(value);
      continue;
    }

    // Image properties. These are set as properties, not HTML strings, so their
    // values can never be parsed as markup. `loading` is passed through unchanged
    // so callers can choose lazy or eager loading.
    if (key === "src" || key === "alt" || key === "loading") {
      node[key] = value;
      continue;
    }

    // aria-* and data-* are attributes with no matching property, so they are
    // set with setAttribute, which takes plain text and never parses HTML.
    if (key.startsWith("aria-") || key.startsWith("data-")) {
      node.setAttribute(key, String(value));
      continue;
    }

    // Event handlers: onClick becomes "click", onSubmit becomes "submit".
    if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value);
      continue;
    }

    // Anything else is ignored on purpose: this helper supports the short list
    // above and nothing more, so it cannot quietly become a way to inject HTML.
  }

  // Children go through the safe path below, never through a string of HTML.
  appendChildren(node, children);

  return node;
}

/**
 * Add one child, or a whole tree of them, to a parent.
 *
 * Four cases, in this order:
 *   1. null / undefined  — nothing to add;
 *   2. an array          — each item is added in turn, so nesting works;
 *   3. a DOM node        — appended as it is;
 *   4. a string/number   — wrapped in a text node, so it is text, not markup.
 *
 * @param {Node} parent
 * @param {*} child
 */
function appendChildren(parent, child) {
  if (child === null || child === undefined) {
    return;
  }

  if (Array.isArray(child)) {
    for (const item of child) {
      appendChildren(parent, item);
    }
    return;
  }

  // A DOM node has a number in nodeType (1 for elements, 3 for text). Checking
  // that is enough here and keeps the helper free of any global Node class.
  const isDomNode =
    typeof child === "object" && typeof child.nodeType === "number";

  if (isDomNode) {
    parent.appendChild(child);
    return;
  }

  if (typeof child === "string" || typeof child === "number") {
    parent.appendChild(document.createTextNode(String(child)));
  }

  // Anything else (true, a function, a plain object) is ignored: it would show
  // up as "[object Object]" or "true", which is never what a page wants.
}
