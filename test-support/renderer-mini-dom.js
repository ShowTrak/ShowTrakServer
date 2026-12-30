// A small element tree for renderer tests that need real parts of a page:
// markup parsed into elements, elements moved and removed, and a focus that is
// lost when the focused element leaves the page, as a browser does it. It
// answers only the calls the redraws under test make (no jsdom, by decision).

const { chainable, fakeElement } = require('../test/helpers/renderer-stubs');

const VOID = new Set(['input', 'br', 'img', 'hr']);
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
const decode = (Text) => Text.replace(/&(amp|lt|gt|quot|#39);/g, (Entity) => ENTITIES[Entity]);
const encode = (Text) => Text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

class MiniNode {
  constructor() {
    this.parentElement = null;
  }
  get isConnected() {
    let El = this;
    while (El.parentElement) El = El.parentElement;
    return !!El.isRoot;
  }
  remove() {
    if (!this.parentElement) return;
    const Siblings = this.parentElement.childNodes;
    Siblings.splice(Siblings.indexOf(this), 1);
    this.parentElement = null;
  }
  insertBeside(Offset, Nodes) {
    for (const Node of Nodes) Node.remove();
    const Siblings = this.parentElement.childNodes;
    Siblings.splice(Siblings.indexOf(this) + Offset, 0, ...Nodes);
    for (const Node of Nodes) Node.parentElement = this.parentElement;
  }
  before(...Nodes) {
    this.insertBeside(0, Nodes);
  }
  after(...Nodes) {
    this.insertBeside(1, Nodes);
  }
  replaceWith(Node) {
    this.before(Node);
    this.remove();
  }
}

class MiniText extends MiniNode {
  constructor(Text) {
    super();
    this.textContent = Text;
  }
  get outerHTML() {
    return encode(this.textContent);
  }
}

class MiniElement extends MiniNode {
  constructor(TagName) {
    super();
    this.tagName = TagName.toUpperCase();
    this.attributes = new Map();
    this.childNodes = [];
    this.style = {};
    this.typed = null;
    this.dataset = {};
    this.classList = {
      add: (Name) => (this.className = `${this.className} ${Name}`.trim()),
      contains: (Name) => this.matches(`.${Name}`),
    };
  }
  get className() {
    return this.getAttribute('class') || '';
  }
  set className(Names) {
    this.setAttribute('class', Names);
  }
  get type() {
    return this.getAttribute('type');
  }
  get children() {
    return this.childNodes.filter((Node) => Node instanceof MiniElement);
  }
  get childElementCount() {
    return this.children.length;
  }
  get firstElementChild() {
    return this.children[0] || null;
  }
  get nextElementSibling() {
    const Siblings = this.parentElement ? this.parentElement.children : [];
    return Siblings[Siblings.indexOf(this) + 1] || null;
  }
  get textContent() {
    return this.childNodes.map((Node) => Node.textContent).join('');
  }
  getAttribute(Name) {
    return this.attributes.has(Name) ? this.attributes.get(Name) : null;
  }
  setAttribute(Name, Value) {
    this.attributes.set(Name, String(Value));
  }
  hasAttribute(Name) {
    return this.attributes.has(Name);
  }
  removeAttribute(Name) {
    this.attributes.delete(Name);
  }
  getAttributeNames() {
    return [...this.attributes.keys()];
  }
  // What a browser shows: the text typed, else the attribute; for a picker the
  // selected entry, else the first.
  get value() {
    if (this.typed != null) return this.typed;
    if (this.tagName !== 'SELECT') return this.getAttribute('value') || '';
    const Options = this.querySelectorAll('option');
    const Selected = Options.find((Option) => Option.hasAttribute('selected')) || Options[0];
    return Selected ? Selected.getAttribute('value') : '';
  }
  set value(Text) {
    this.typed = String(Text);
  }
  contains(Node) {
    for (let El = Node; El; El = El.parentElement) if (El === this) return true;
    return false;
  }
  matches(Selector) {
    return Selector.split(',').some((One) => {
      const Steps = One.trim().split(/\s+/);
      if (!this.matchesStep(Steps.pop())) return false;
      for (let El = this.parentElement; El && Steps.length; El = El.parentElement) {
        if (El.matchesStep(Steps[Steps.length - 1])) Steps.pop();
      }
      return !Steps.length;
    });
  }
  matchesStep(Step) {
    return Step.match(/[#.]?[\w-]+|\[[^\]]+\]/g).every((Part) => {
      if (Part[0] === '#') return this.getAttribute('id') === Part.slice(1);
      if (Part[0] === '.') {
        return this.className.split(/\s+/).includes(Part.slice(1));
      }
      if (Part[0] !== '[') return this.tagName === Part.toUpperCase();
      const [, Name, , Value] = /^\[([\w-]+)(="([^"]*)")?\]$/.exec(Part);
      return Value === undefined ? this.hasAttribute(Name) : this.getAttribute(Name) === Value;
    });
  }
  closest(Selector) {
    for (let El = this; El; El = El.parentElement) if (El.matches(Selector)) return El;
    return null;
  }
  querySelectorAll(Selector) {
    return this.children.flatMap((Child) => [
      ...(Child.matches(Selector) ? [Child] : []),
      ...Child.querySelectorAll(Selector),
    ]);
  }
  querySelector(Selector) {
    return this.querySelectorAll(Selector)[0] || null;
  }
  getBoundingClientRect() {
    return { left: 0, right: 0, top: 0, bottom: 0 };
  }
  append(...Nodes) {
    for (const Node of Nodes) {
      Node.remove();
      Node.parentElement = this;
      this.childNodes.push(Node);
    }
  }
  get innerHTML() {
    return this.childNodes.map((Node) => Node.outerHTML).join('');
  }
  set innerHTML(Html) {
    for (const Node of [...this.childNodes]) Node.remove();
    let Parent = this;
    for (const [Token] of Html.matchAll(/<\/?[a-z](?:"[^"]*"|[^">])*>|[^<]+/gi)) {
      if (Token[0] !== '<') Parent.append(new MiniText(decode(Token)));
      else if (Token[1] === '/') Parent = Parent.parentElement;
      else {
        const El = new MiniElement(/^<([\w-]+)/.exec(Token)[1]);
        const Rest = Token.replace(/^<[\w-]+/, '').replace(/\/?>$/, '');
        for (const [, Name, , Value] of Rest.matchAll(/([\w-]+)(="([^"]*)")?/g)) {
          El.setAttribute(Name, decode(Value || ''));
        }
        Parent.append(El);
        if (!VOID.has(El.tagName.toLowerCase())) Parent = El;
      }
    }
  }
  get outerHTML() {
    const Tag = this.tagName.toLowerCase();
    const Attributes = [...this.attributes].map(([Name, Value]) => ` ${Name}="${encode(Value)}"`);
    return `<${Tag}${Attributes.join('')}>${VOID.has(Tag) ? '' : `${this.innerHTML}</${Tag}>`}`;
  }
}

/**
 * Install `document` and `$` over a page whose one element is `<div id=HostID>`.
 * `$` finds that element, wraps an element it is given, records delegated
 * handlers and answers everything else with the chainable no-op.
 */
function installMiniDom(HostID) {
  const Body = new MiniElement('body');
  Body.isRoot = true;
  // Where notifications go; no test here looks at them.
  Body.appendChild = () => {};
  const Host = new MiniElement('div');
  Host.setAttribute('id', HostID);
  Body.append(Host);

  let Focused = null;
  const Delegated = [];
  const Dialogs = [];
  let Confirm = null;
  let Observed = null;

  global.document = {
    body: Body,
    get activeElement() {
      return Focused && Focused.isConnected ? Focused : Body;
    },
    getElementById: () => null,
    querySelector: (Selector) => Body.querySelector(Selector),
    querySelectorAll: (Selector) => Body.querySelectorAll(Selector),
    addEventListener() {},
    removeEventListener() {},
    createElement(TagName) {
      if (TagName === 'span') return new MiniElement(TagName);
      if (TagName !== 'template') return fakeElement();
      const Content = new MiniElement('template');
      return {
        content: Content,
        set innerHTML(Html) {
          Content.innerHTML = Html;
          for (const Node of Content.childNodes) Node.parentElement = null;
        },
      };
    },
  };
  global.window = { addEventListener() {}, innerWidth: 1000, innerHeight: 800 };
  global.Element = MiniElement;
  MiniElement.prototype.focus = function () {
    Focused = this;
  };
  global.HTMLInputElement = class {
    static [Symbol.hasInstance](Node) {
      return Node.tagName === 'INPUT';
    }
  };
  global.MutationObserver = class {
    constructor(Callback) {
      Observed = Callback;
    }
    observe() {}
  };
  global.CSS = { escape: (Value) => String(Value) };
  global.$ = global.jQuery = (What) => {
    if (What === `#${HostID}`) return { 0: Host, length: 1, empty: () => (Host.innerHTML = '') };
    if (What === global.document) {
      return { on: (Events, Selector, Handler) => Delegated.push([Events, Selector, Handler]) };
    }
    if (What === Body) return { append: (Html) => Dialogs.push(Html) };
    if (What === '#CONFIRM_TOAST_CONFIRM') {
      return { on: (_Event, Handler) => (Confirm = Handler), trigger() {} };
    }
    if (What instanceof MiniElement) {
      return { attr: (Name) => What.getAttribute(Name) ?? undefined, val: () => What.value };
    }
    return chainable();
  };

  const page = {
    Host,
    find: (Selector) => Host.querySelector(Selector),
    /** Tell the page's MutationObserver what is new, as a browser does after a change. */
    settle: () => Observed?.([{ addedNodes: [Host] }]),
    focus: (El) => (Focused = El),
    /** Send an event to an element's delegated handlers. */
    fire: (El, Event) =>
      Promise.all(
        Delegated.filter(
          ([Events, Selector]) =>
            typeof Selector === 'string' &&
            Events.split(' ').includes(Event) &&
            El.closest(Selector)
        ).map(([, Selector, Handler]) =>
          Handler.call(El.closest(Selector), { target: El, stopPropagation() {} })
        )
      ),
    /** One key: it goes into the focused field, or nowhere if none has the focus. */
    key: (Character) => {
      const El = global.document.activeElement;
      if (El === Body) return;
      El.value = El.value + Character;
      page.fire(El, 'input');
      page.settle();
    },
    /** The text of the last confirmation asked. */
    question: () => {
      const Html = Dialogs[Dialogs.length - 1];
      return Html ? decode(/id="CONFIRM_TOAST_MESSAGE">([^<]*)</.exec(Html)[1]) : null;
    },
    questions: () => Dialogs.length,
    confirm: () => Confirm(),
  };
  return page;
}

module.exports = { installMiniDom };
