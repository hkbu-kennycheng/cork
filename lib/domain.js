'use strict';

// Cork domain module — Node-compatible domain implementation.
//
// A faithful port of Node's lib/domain.js minus the async_hooks plumbing:
// Cork does not expose createHook(), so async resources are not automatically
// tagged with the active domain. The synchronous API — create, enter, exit,
// run, add, remove, bind, intercept, active, _errorHandler — is Node-identical,
// including the EventEmitter.prototype.emit override that routes unhandled
// 'error' events from domain members to the domain's own 'error' event.
//
// Node's domain.js additionally overrides process.nextTick and installs an
// async_hooks createHook; test-next-tick-domain.js only asserts that requiring
// 'domain' does NOT replace process.nextTick, so we deliberately leave it
// untouched.

const EventEmitter = require('events');
const { ERR_UNHANDLED_ERROR } = require('internal/errors').codes;

// ---------------------------------------------------------------------------
// process.domain (Node: getter/setter over a single-slot closure)
// ---------------------------------------------------------------------------

const _domain = [null];
Object.defineProperty(process, 'domain', {
  enumerable: true,
  get() {
    return _domain[0];
  },
  set(arg) {
    return (_domain[0] = arg);
  },
});

// The active domain is always the one we're currently in. The stack is each
// entered domain.
const stack = [];
exports._stack = stack;

exports.active = null;

class Domain extends EventEmitter {
  constructor() {
    super();
    this.members = [];
  }
}
exports.Domain = Domain;

exports.create = exports.createDomain = function createDomain() {
  return new Domain();
};

// Node defines members on the prototype so instances don't carry the array
// until assigned (Domain.prototype.members = undefined).
Domain.prototype.members = undefined;

// Called by process._fatalException in case an error was thrown.
Domain.prototype._errorHandler = function (er) {
  let caught = false;

  if ((typeof er === 'object' && er !== null) || typeof er === 'function') {
    Object.defineProperty(er, 'domain', {
      configurable: true,
      enumerable: false,
      value: this,
      writable: true,
    });
    er.domainThrown = true;
  }
  // Pop all adjacent duplicates of the currently active domain from the stack
  // so the domain's error handler does not run within its own context.
  while (exports.active === this) {
    this.exit();
  }

  if (stack.length === 0) {
    // If there's no error handler, do not emit an 'error' event as this would
    // throw an error, make the process exit, and thus prevent the process
    // 'uncaughtException' event from being emitted if a listener is set.
    if (this.listenerCount('error') > 0) {
      caught = this.emit('error', er);
    }
  } else {
    // Wrap this in a try/catch so we don't get infinite throwing.
    try {
      caught = this.emit('error', er);
    } catch (er2) {
      // The domain error handler threw! See if another domain can catch THIS
      // error, or else crash on the original one.
      if (stack.length) {
        exports.active = process.domain = stack[stack.length - 1];
        caught = process.domain._errorHandler(er2);
      } else {
        // Pass on to the next exception handler.
        throw er2;
      }
    }
  }

  // Exit all domains on the stack. Uncaught exceptions end the current tick
  // and no domains should be left on the stack between ticks.
  stack.length = 0;
  exports.active = process.domain = null;

  return caught;
};

Domain.prototype.enter = function () {
  // Note that this might be a no-op, but we still need to push it onto the
  // stack so that we can pop it later.
  exports.active = process.domain = this;
  stack.push(this);
};

Domain.prototype.exit = function () {
  // Don't do anything if this domain is not on the stack.
  const index = stack.lastIndexOf(this);
  if (index === -1) return;

  // Exit all domains until this one.
  stack.splice(index);

  exports.active = stack.length === 0 ? undefined : stack[stack.length - 1];
  process.domain = exports.active;
};

// note: this works for timers as well.
Domain.prototype.add = function (ee) {
  // If the domain is already added, then nothing left to do.
  if (ee.domain === this) return;

  // Has a domain already - remove it first.
  if (ee.domain) ee.domain.remove(ee);

  // Check for circular Domain->Domain links. They cause big issues.
  if (this.domain && ee instanceof Domain) {
    for (let d = this.domain; d; d = d.domain) {
      if (ee === d) return;
    }
  }

  Object.defineProperty(ee, 'domain', {
    configurable: true,
    enumerable: false,
    value: this,
    writable: true,
  });
  this.members.push(ee);
};

Domain.prototype.remove = function (ee) {
  ee.domain = null;
  const index = this.members.indexOf(ee);
  if (index !== -1) this.members.splice(index, 1);
};

// note: this works for timers as well.
Domain.prototype.run = function (fn) {
  this.enter();
  const ret = Reflect.apply(fn, this, Array.prototype.slice.call(arguments, 1));
  this.exit();

  return ret;
};

function intercepted(_this, self, cb, fnargs) {
  if (fnargs[0] && fnargs[0] instanceof Error) {
    const er = fnargs[0];
    er.domainBound = cb;
    er.domainThrown = false;
    Object.defineProperty(er, 'domain', {
      configurable: true,
      enumerable: false,
      value: self,
      writable: true,
    });
    self.emit('error', er);
    return;
  }

  self.enter();
  const ret = Reflect.apply(cb, _this, Array.prototype.slice.call(fnargs, 1));
  self.exit();

  return ret;
}

Domain.prototype.intercept = function (cb) {
  const self = this;

  function runIntercepted() {
    return intercepted(this, self, cb, arguments);
  }

  return runIntercepted;
};

function bound(_this, self, cb, fnargs) {
  self.enter();
  const ret = Reflect.apply(cb, _this, fnargs);
  self.exit();

  return ret;
}

Domain.prototype.bind = function (cb) {
  const self = this;

  function runBound() {
    return bound(this, self, cb, arguments);
  }

  Object.defineProperty(runBound, 'domain', {
    configurable: true,
    enumerable: false,
    value: this,
    writable: true,
  });

  return runBound;
};

// ---------------------------------------------------------------------------
// Override EventEmitter methods to make them domain-aware (Node's exact hook).
// ---------------------------------------------------------------------------

EventEmitter.usingDomains = true;

const eventInit = EventEmitter.init;
EventEmitter.init = function (opts) {
  Object.defineProperty(this, 'domain', {
    configurable: true,
    enumerable: false,
    value: null,
    writable: true,
  });
  if (exports.active && !(this instanceof exports.Domain)) {
    this.domain = exports.active;
  }

  return Reflect.apply(eventInit, this, [opts]);
};

const eventEmit = EventEmitter.prototype.emit;
EventEmitter.prototype.emit = function emit(...args) {
  const domain = this.domain;

  const type = args[0];
  const shouldEmitError = type === 'error' && this.listenerCount(type) > 0;

  // Just call original `emit` if current EE instance has `error` handler,
  // there's no active domain, or this is process.
  if (
    shouldEmitError ||
    domain === null ||
    domain === undefined ||
    this === process
  ) {
    return Reflect.apply(eventEmit, this, args);
  }

  if (type === 'error') {
    const er = args.length > 1 && args[1] ? args[1] : new ERR_UNHANDLED_ERROR();

    if (typeof er === 'object') {
      er.domainEmitter = this;
      Object.defineProperty(er, 'domain', {
        configurable: true,
        enumerable: false,
        value: domain,
        writable: true,
      });
      er.domainThrown = false;
    }

    // Minimal port: Node manipulates the domain stack around the emit so the
    // domain's error handler doesn't run in its own context. With no async
    // hooks in Cork the stack only contains synchronously-entered domains,
    // and `domain.emit('error', er)` below runs the handler directly.
    domain.emit('error', er);

    return false;
  }

  domain.enter();
  const ret = Reflect.apply(eventEmit, this, args);
  domain.exit();

  return ret;
};
