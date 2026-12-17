// A small recording jQuery fake for the client-info-audio DOM tests
// (renderer-audio-devices-dom.test.js). It answers only the call shapes that
// module uses (no jsdom, by decision): node() is one element, and
// installDom(registry) points the global $ at a map of selector -> node, with
// every unknown selector an empty (length 0) selection.

/** A tiny element model: attributes, value, text, classes, and child lookups. */
function node(init = {}) {
  const n = {
    attrs: { ...(init.attrs || {}) },
    value: init.value,
    textValue: '',
    htmlValue: null,
    classes: new Set(init.classes || []),
    focused: !!init.focused,
    children: init.children || {},
    closestMap: init.closest || {},
    siblingsMap: init.siblings || {},
    handlers: [],
    triggered: [],
    open: init.open,
    length: init.length === 0 ? 0 : 1,
  };
  Object.assign(n, {
    attr(k, v) {
      if (v === undefined) return n.attrs[k];
      n.attrs[k] = String(v);
      return n;
    },
    removeAttr(k) {
      delete n.attrs[k];
      return n;
    },
    val(v) {
      if (v === undefined) return n.value;
      n.value = v;
      return n;
    },
    text(v) {
      n.textValue = v;
      return n;
    },
    html(v) {
      n.htmlValue = v;
      return n;
    },
    toggleClass(c, on) {
      if (on) n.classes.add(c);
      else n.classes.delete(c);
      return n;
    },
    prop(k, v) {
      if (v === undefined) return n[k];
      n[k] = v;
      return n;
    },
    is(sel) {
      if (sel === ':focus') return n.focused;
      if (sel === ':checked') return !!n.checked;
      return false;
    },
    find(sel) {
      return n.children[sel] || node({ length: 0 });
    },
    closest(sel) {
      return n.closestMap[sel] || node({ length: 0 });
    },
    siblings(sel) {
      return n.siblingsMap[sel] || node({ length: 0 });
    },
    trigger(evt) {
      n.triggered.push(evt);
      return n;
    },
    off() {
      return n;
    },
    on(evt, sel, fn) {
      n.handlers.push({ evt, sel, fn });
      return n;
    },
  });
  return n;
}

function installDom(registry) {
  global.$ = (arg) => (typeof arg === 'string' ? registry[arg] || node({ length: 0 }) : arg);
  global.CSS = { escape: (v) => String(v) };
}

module.exports = { node, installDom };
