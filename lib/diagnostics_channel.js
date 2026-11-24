'use strict';

const { ERR_INVALID_ARG_TYPE } = require('internal/errors').codes;
const { validateFunction, validateObject } = require('internal/validators');

function validateChannelName(name) {
  if (typeof name !== 'string' && typeof name !== 'symbol') {
    throw new ERR_INVALID_ARG_TYPE('channel', ['string', 'symbol'], name);
  }
}

class Channel {
  constructor(name) {
    this.name = name;
    this._index = undefined;
    this._subscribers = [];
    this._stores = new Map();
  }

  get hasSubscribers() {
    return this._subscribers.length > 0 || this._stores.size > 0;
  }

  publish(message) {
    const subs = this._subscribers;
    for (let i = 0; i < subs.length; i++) {
      try {
        subs[i](message, this.name);
      } catch (err) {
        process.nextTick(() => { throw err; });
      }
    }
  }

  subscribe(subscription) {
    validateFunction(subscription, 'subscription');
    this._subscribers = [...this._subscribers, subscription];
  }

  unsubscribe(subscription) {
    const idx = this._subscribers.indexOf(subscription);
    if (idx === -1) return false;
    this._subscribers = this._subscribers.filter((_, i) => i !== idx);
    return true;
  }

  bindStore(store, transform) {
    validateObject(store, 'store');
    if (transform !== undefined) validateFunction(transform, 'transform');
    this._stores.set(store, transform);
  }

  unbindStore(store) {
    return this._stores.delete(store);
  }

  runStores(context, fn, thisArg, ...args) {
    validateFunction(fn, 'fn');
    let wrapped = () => {
      if (this._subscribers.length > 0) this.publish(context);
      return Reflect.apply(fn, thisArg, args);
    };
    for (const [store, transform] of this._stores) {
      const prev = wrapped;
      let val = context;
      if (transform) {
        try {
          val = transform(context);
        } catch (err) {
          process.nextTick(() => {
            if (typeof process._fatalException === 'function') process._fatalException(err);
            else throw err;
          });
          continue;
        }
      }
      wrapped = () => store.run(val, prev);
    }
    return wrapped();
  }
}

const channels = new Map();

function channel(name) {
  validateChannelName(name);
  let ch = channels.get(name);
  if (!ch) {
    ch = new Channel(name);
    channels.set(name, ch);
  }
  return ch;
}

function hasSubscribers(name) {
  validateChannelName(name);
  const ch = channels.get(name);
  return ch ? ch.hasSubscribers : false;
}

function subscribe(name, onMessage) {
  return channel(name).subscribe(onMessage);
}

function unsubscribe(name, onMessage) {
  return channel(name).unsubscribe(onMessage);
}

const kTracingKeys = ['start', 'end', 'asyncStart', 'asyncEnd', 'error'];

class TracingChannel {
  constructor(nameOrChannels) {
    if (typeof nameOrChannels === 'string') {
      for (const k of kTracingKeys) {
        this[k] = channel(`tracing:${nameOrChannels}:${k}`);
      }
    } else if (nameOrChannels instanceof TracingChannel) {
      for (const k of kTracingKeys) {
        this[k] = nameOrChannels[k];
      }
    } else {
      if (!nameOrChannels || typeof nameOrChannels !== 'object') {
        throw new ERR_INVALID_ARG_TYPE('nameOrChannels', ['string', 'TracingChannel', 'Object'], nameOrChannels);
      }
      for (const k of kTracingKeys) {
        const ch = nameOrChannels[k];
        if (ch === undefined || ch === null) {
          Object.keys(ch);
        }
        if (!(ch instanceof Channel)) {
          throw Object.assign(new TypeError(`The "nameOrChannels.${k}" property must be an instance of Channel. Received ${ch}`), {
            code: 'ERR_INVALID_ARG_TYPE',
          });
        }
        this[k] = ch;
      }
    }
  }

  get hasSubscribers() {
    return kTracingKeys.some((k) => this[k].hasSubscribers);
  }

  subscribe(subscribers) {
    validateObject(subscribers, 'subscribers');
    for (const k of kTracingKeys) {
      if (subscribers[k] !== undefined) {
        this[k].subscribe(subscribers[k]);
      }
    }
  }

  unsubscribe(subscribers) {
    validateObject(subscribers, 'subscribers');
    let ok = true;
    for (const k of kTracingKeys) {
      if (subscribers[k] !== undefined) {
        if (!this[k].unsubscribe(subscribers[k])) ok = false;
      }
    }
    return ok;
  }

  traceSync(fn, context = {}, thisArg, ...args) {
    validateFunction(fn, 'fn');
    if (!this.hasSubscribers) return Reflect.apply(fn, thisArg, args);
    return this.start.runStores(context, () => {
      try {
        const res = Reflect.apply(fn, thisArg, args);
        context.result = res;
        return res;
      } catch (err) {
        context.error = err;
        if (this.error.hasSubscribers) this.error.publish(context);
        throw err;
      } finally {
        if (this.end.hasSubscribers) this.end.publish(context);
      }
    });
  }

  tracePromise(fn, context = {}, thisArg, ...args) {
    validateFunction(fn, 'fn');
    if (!this.hasSubscribers) return Reflect.apply(fn, thisArg, args);
    return this.start.runStores(context, () => {
      let promise;
      try {
        promise = Reflect.apply(fn, thisArg, args);
        if (this.end.hasSubscribers) this.end.publish(context);
      } catch (err) {
        context.error = err;
        if (this.error.hasSubscribers) this.error.publish(context);
        if (this.end.hasSubscribers) this.end.publish(context);
        return Promise.reject(err);
      }
      return Promise.resolve(promise).then(
        (res) => {
          context.result = res;
          if (this.asyncStart.hasSubscribers) this.asyncStart.publish(context);
          if (this.asyncEnd.hasSubscribers) this.asyncEnd.publish(context);
          return res;
        },
        (err) => {
          context.error = err;
          if (this.asyncStart.hasSubscribers) this.asyncStart.publish(context);
          if (this.error.hasSubscribers) this.error.publish(context);
          if (this.asyncEnd.hasSubscribers) this.asyncEnd.publish(context);
          throw err;
        },
      );
    });
  }

  traceCallback(fn, position = -1, context = {}, thisArg, ...args) {
    validateFunction(fn, 'fn');
    if (!this.hasSubscribers) return Reflect.apply(fn, thisArg, args);
    const cbIdx = position < 0 ? args.length + position : position;
    const origCb = args[cbIdx];
    validateFunction(origCb, 'callback');
    const wrappedCb = (...cbArgs) => {
      if (cbArgs[0]) context.error = cbArgs[0];
      else context.result = cbArgs[1];
      return this.asyncStart.runStores(context, () => {
        if (cbArgs[0] && this.error.hasSubscribers) this.error.publish(context);
        try {
          return Reflect.apply(origCb, this, cbArgs);
        } catch (err) {
          context.error = err;
          if (this.error.hasSubscribers) this.error.publish(context);
          throw err;
        } finally {
          if (this.asyncEnd.hasSubscribers) this.asyncEnd.publish(context);
        }
      });
    };
    const callArgs = args.slice();
    callArgs[cbIdx] = wrappedCb;
    return this.start.runStores(context, () => {
      try {
        return Reflect.apply(fn, thisArg, callArgs);
      } catch (err) {
        context.error = err;
        if (this.error.hasSubscribers) this.error.publish(context);
        throw err;
      } finally {
        if (this.end.hasSubscribers) this.end.publish(context);
      }
    });
  }
}

function tracingChannel(nameOrChannels) {
  return new TracingChannel(nameOrChannels);
}

module.exports = {
  Channel,
  TracingChannel,
  channel,
  hasSubscribers,
  subscribe,
  unsubscribe,
  tracingChannel,
};
