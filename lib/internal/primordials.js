'use strict';
// Cork primordials shim — Node's primordials, provided as a plain module so
// ported Node source files can keep their `const { ... } = primordials;`
// destructuring line by adding `const primordials = require('internal/primordials');`.
//
// All prototype-method helpers are extracted uncurried (Function.prototype.call.bind)
// so they are safe to call as plain functions under 'use strict'.

const FunctionPrototypeCall = Function.prototype.call.bind(Function.prototype.call);
const FunctionPrototypeBind = Function.prototype.call.bind(Function.prototype.bind);

// uncurryThis (Node's primordials.uncurryThis): g(receiver, ...args) => fn.call(receiver, ...args)
function uncurryThis(fn) {
  return Function.prototype.call.bind(fn);
}

// Array
const ArrayPrototype = Array.prototype;
const ArrayIsArray = Array.isArray;
const ArrayPrototypePush = uncurryThis(ArrayPrototype.push);
const ArrayPrototypePop = uncurryThis(ArrayPrototype.pop);
const ArrayPrototypeJoin = uncurryThis(ArrayPrototype.join);
const ArrayPrototypeSlice = uncurryThis(ArrayPrototype.slice);
const ArrayPrototypeMap = uncurryThis(ArrayPrototype.map);
const ArrayPrototypeFilter = uncurryThis(ArrayPrototype.filter);
const ArrayPrototypeForEach = uncurryThis(ArrayPrototype.forEach);
const ArrayPrototypeIndexOf = uncurryThis(ArrayPrototype.indexOf);
const ArrayPrototypeIncludes = uncurryThis(ArrayPrototype.includes);
const ArrayPrototypeSort = uncurryThis(ArrayPrototype.sort);
const ArrayPrototypeSplice = uncurryThis(ArrayPrototype.splice);
const ArrayPrototypeUnshift = uncurryThis(ArrayPrototype.unshift);
const ArrayPrototypePushApply = Function.prototype.apply.bind(ArrayPrototype.push);
const ArrayPrototypeConcat = uncurryThis(ArrayPrototype.concat);
const ArrayPrototypeFind = uncurryThis(ArrayPrototype.find);
const ArrayPrototypeFindIndex = uncurryThis(ArrayPrototype.findIndex);
const ArrayPrototypeLastIndexOf = uncurryThis(ArrayPrototype.lastIndexOf);
const ArrayPrototypeReduce = uncurryThis(ArrayPrototype.reduce);
const ArrayPrototypeSome = uncurryThis(ArrayPrototype.some);
const ArrayPrototypeEvery = uncurryThis(ArrayPrototype.every);

// Object
const ObjectPrototype = Object.prototype;
const ObjectAssign = Object.assign;
const ObjectCreate = Object.create;
const ObjectDefineProperty = Object.defineProperty;
const ObjectDefineProperties = Object.defineProperties;
const ObjectFreeze = Object.freeze;
const ObjectSeal = Object.seal;
const ObjectIsExtensible = Object.isExtensible;
const ObjectKeys = Object.keys;
const ObjectValues = Object.values;
const ObjectEntries = Object.entries;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectSetPrototypeOf = Object.setPrototypeOf;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectGetOwnPropertyNames = Object.getOwnPropertyNames;
const ObjectGetOwnPropertySymbols = Object.getOwnPropertySymbols;
const ObjectGetOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
const ObjectFromEntries = Object.fromEntries;
const ObjectIs = Object.is;
const ObjectPrototypeHasOwnProperty = uncurryThis(ObjectPrototype.hasOwnProperty);
const ObjectPrototypeToString = uncurryThis(ObjectPrototype.toString);
const ObjectPrototypeIsPrototypeOf = uncurryThis(ObjectPrototype.isPrototypeOf);
const ObjectPrototypePropertyIsEnumerable = uncurryThis(ObjectPrototype.propertyIsEnumerable);
const ObjectPrototypeValueOf = uncurryThis(ObjectPrototype.valueOf);

// Function
const FunctionPrototype = Function.prototype;
const FunctionPrototypeToString = uncurryThis(FunctionPrototype.toString);
const FunctionPrototypeSymbolHasInstance = uncurryThis(FunctionPrototype[Symbol.hasInstance]);

// Reflect
const ReflectApply = Reflect.apply;
const ReflectConstruct = Reflect.construct;
const ReflectOwnKeys = Reflect.ownKeys;
const ReflectGet = Reflect.get;
const ReflectSet = Reflect.set;
const ReflectGetPrototypeOf = Reflect.getPrototypeOf;

// JSON
const JSONStringify = JSON.stringify;
const JSONParse = JSON.parse;

// Number
const NumberPrototype = Number.prototype;
const NumberIsNaN = Number.isNaN;
const NumberIsFinite = Number.isFinite;
const NumberIsInteger = Number.isInteger;
const NumberIsSafeInteger = Number.isSafeInteger;
const NumberParseFloat = Number.parseFloat;
const NumberParseInt = Number.parseInt;
const NumberPrototypeToString = uncurryThis(NumberPrototype.toString);
const NumberPrototypeValueOf = uncurryThis(NumberPrototype.valueOf);
const NumberMAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const NumberMIN_SAFE_INTEGER = Number.MIN_SAFE_INTEGER;
const NumberPOSITIVE_INFINITY = Infinity;
const NumberNEGATIVE_INFINITY = -Infinity;
const NumberEPSILON = Number.EPSILON;

// Math
const MathAbs = Math.abs;
const MathFloor = Math.floor;
const MathMax = Math.max;
const MathMin = Math.min;
const MathRound = Math.round;
const MathSqrt = Math.sqrt;
const MathTrunc = Math.trunc;
const MathCeil = Math.ceil;
const MathPow = Math.pow;
const MathLog = Math.log;
const MathExp = Math.exp;

// String
const StringPrototype = String.prototype;
const StringPrototypeCharCodeAt = uncurryThis(StringPrototype.charCodeAt);
const StringPrototypeCodePointAt = uncurryThis(StringPrototype.codePointAt);
const StringPrototypeIndexOf = uncurryThis(StringPrototype.indexOf);
const StringPrototypeLastIndexOf = uncurryThis(StringPrototype.lastIndexOf);
const StringPrototypeSlice = uncurryThis(StringPrototype.slice);
const StringPrototypeSplit = uncurryThis(StringPrototype.split);
const StringPrototypeReplace = uncurryThis(StringPrototype.replace);
const StringPrototypeReplaceAll = uncurryThis(StringPrototype.replaceAll);
const StringPrototypeIncludes = uncurryThis(StringPrototype.includes);
const StringPrototypeStartsWith = uncurryThis(StringPrototype.startsWith);
const StringPrototypeEndsWith = uncurryThis(StringPrototype.endsWith);
const StringPrototypeRepeat = uncurryThis(StringPrototype.repeat);
const StringPrototypePadStart = uncurryThis(StringPrototype.padStart);
const StringPrototypePadEnd = uncurryThis(StringPrototype.padEnd);
const StringPrototypeNormalize = uncurryThis(StringPrototype.normalize);
const StringPrototypeToLowerCase = uncurryThis(StringPrototype.toLowerCase);
const StringPrototypeToUpperCase = uncurryThis(StringPrototype.toUpperCase);
const StringPrototypeTrim = uncurryThis(StringPrototype.trim);
const StringPrototypeTrimStart = uncurryThis(StringPrototype.trimStart);
const StringPrototypeTrimEnd = uncurryThis(StringPrototype.trimEnd);
const StringPrototypeValueOf = uncurryThis(StringPrototype.valueOf);
const StringPrototypeConcat = uncurryThis(StringPrototype.concat);
const StringPrototypeSubstr = uncurryThis(StringPrototype.substr);
const StringPrototypeAt = uncurryThis(StringPrototype.at);

// BigInt
const BigIntPrototype = BigInt.prototype;
const BigIntPrototypeValueOf = uncurryThis(BigIntPrototype.valueOf);
const BigIntPrototypeToString = uncurryThis(BigIntPrototype.toString);

// Boolean
const BooleanPrototype = Boolean.prototype;
const BooleanPrototypeValueOf = uncurryThis(BooleanPrototype.valueOf);
const BooleanPrototypeToString = uncurryThis(BooleanPrototype.toString);

// Symbol
if (typeof Symbol.dispose !== 'symbol') {
  Object.defineProperty(Symbol, 'dispose', {
    value: Symbol('Symbol.dispose'),
    writable: false,
    enumerable: false,
    configurable: false,
  });
}
if (typeof Symbol.asyncDispose !== 'symbol') {
  Object.defineProperty(Symbol, 'asyncDispose', {
    value: Symbol('Symbol.asyncDispose'),
    writable: false,
    enumerable: false,
    configurable: false,
  });
}
const SymbolPrototype = Symbol.prototype;
const SymbolDispose = Symbol.dispose;
const SymbolPrototypeToString = uncurryThis(SymbolPrototype.toString);
const SymbolPrototypeValueOf = uncurryThis(SymbolPrototype.valueOf);
const SymbolFor = Symbol.for;
const SymbolKeyFor = Symbol.keyFor;
const SymbolIterator = Symbol.iterator;
const SymbolToPrimitive = Symbol.toPrimitive;
const SymbolToStringTag = Symbol.toStringTag;
const SymbolAsyncIterator = Symbol.asyncIterator;
const SymbolHasInstance = Symbol.hasInstance;

// Date
const DatePrototype = Date.prototype;
const DatePrototypeGetTime = uncurryThis(DatePrototype.getTime);
const DatePrototypeToISOString = uncurryThis(DatePrototype.toISOString);
const DatePrototypeToString = uncurryThis(DatePrototype.toString);

// RegExp
const RegExpPrototype = RegExp.prototype;
const RegExpPrototypeExec = uncurryThis(RegExpPrototype.exec);
const RegExpPrototypeToString = uncurryThis(RegExpPrototype.toString);
const RegExpPrototypeTest = uncurryThis(RegExpPrototype.test);
const RegExpPrototypeSymbolReplace = uncurryThis(RegExpPrototype[Symbol.replace]);
const RegExpPrototypeSymbolSplit = uncurryThis(RegExpPrototype[Symbol.split]);
const RegExpPrototypeSymbolMatch = uncurryThis(RegExpPrototype[Symbol.match]);
const RegExpPrototypeSymbolSearch = uncurryThis(RegExpPrototype[Symbol.search]);

// Map / Set / WeakMap / WeakSet
const MapPrototype = Map.prototype;
const MapPrototypeGet = uncurryThis(MapPrototype.get);
const MapPrototypeSet = uncurryThis(MapPrototype.set);
const MapPrototypeDelete = uncurryThis(MapPrototype.delete);
const MapPrototypeHas = uncurryThis(MapPrototype.has);
const MapPrototypeEntries = uncurryThis(MapPrototype.entries);
const MapPrototypeValues = uncurryThis(MapPrototype.values);
const MapPrototypeKeys = uncurryThis(MapPrototype.keys);
const MapPrototypeClear = uncurryThis(MapPrototype.clear);
const MapPrototypeGetSize = uncurryThis(Object.getOwnPropertyDescriptor(MapPrototype, 'size').get);

const SetPrototype = Set.prototype;
const SetPrototypeAdd = uncurryThis(SetPrototype.add);
const SetPrototypeDelete = uncurryThis(SetPrototype.delete);
const SetPrototypeHas = uncurryThis(SetPrototype.has);
const SetPrototypeValues = uncurryThis(SetPrototype.values);
const SetPrototypeKeys = uncurryThis(SetPrototype.keys);
const SetPrototypeEntries = uncurryThis(SetPrototype.entries);
const SetPrototypeClear = uncurryThis(SetPrototype.clear);
const SetPrototypeGetSize = uncurryThis(Object.getOwnPropertyDescriptor(SetPrototype, 'size').get);

const WeakMapPrototype = WeakMap.prototype;
const WeakMapPrototypeGet = uncurryThis(WeakMapPrototype.get);
const WeakMapPrototypeSet = uncurryThis(WeakMapPrototype.set);
const WeakMapPrototypeDelete = uncurryThis(WeakMapPrototype.delete);
const WeakMapPrototypeHas = uncurryThis(WeakMapPrototype.has);

const WeakSetPrototype = WeakSet.prototype;
const WeakSetPrototypeAdd = uncurryThis(WeakSetPrototype.add);
const WeakSetPrototypeDelete = uncurryThis(WeakSetPrototype.delete);
const WeakSetPrototypeHas = uncurryThis(WeakSetPrototype.has);

// TypedArray / ArrayBuffer / DataView
const TypedArray = Object.getPrototypeOf(Int8Array);
const TypedArrayPrototype = Object.getPrototypeOf(Int8Array.prototype);
const TypedArrayPrototypeGetLength = uncurryThis(Object.getOwnPropertyDescriptor(TypedArrayPrototype, 'length').get);
const TypedArrayPrototypeGetSymbolToStringTag = uncurryThis(Object.getOwnPropertyDescriptor(TypedArrayPrototype, Symbol.toStringTag).get);
const ArrayBufferPrototype = ArrayBuffer.prototype;
const ArrayBufferPrototypeGetByteLength = uncurryThis(Object.getOwnPropertyDescriptor(ArrayBufferPrototype, 'byteLength').get);
const DataViewPrototype = DataView.prototype;
const DataViewPrototypeGetByteLength = uncurryThis(Object.getOwnPropertyDescriptor(DataViewPrototype, 'byteLength').get);

// Promise
const PromisePrototype = Promise.prototype;
const PromisePrototypeThen = uncurryThis(PromisePrototype.then);
const PromisePrototypeCatch = uncurryThis(PromisePrototype.catch);
const PromisePrototypeFinally = uncurryThis(PromisePrototype.finally);

// Error
const ErrorPrototype = Error.prototype;
const ErrorPrototypeToString = uncurryThis(ErrorPrototype.toString);
const ErrorCaptureStackTrace = (obj, fn) => {
  if (typeof Error.captureStackTrace === 'function') {
    Error.captureStackTrace(obj, fn);
  }
};

// Error subclass prototypes (used for `instanceof` / prototype checks)
const AggregateErrorPrototype = AggregateError.prototype;
const TypeErrorPrototype = TypeError.prototype;
const RangeErrorPrototype = RangeError.prototype;
const SyntaxErrorPrototype = SyntaxError.prototype;
const URIErrorPrototype = URIError.prototype;

// SafeSet / SafeMap / SafeWeakMap / SafeWeakSet — Cork maps Node's Safe*
// classes to native builtins (Node's are realm-hardened; semantics match).
const SafeSet = Set;
const SafeMap = Map;
const SafeWeakMap = WeakMap;
const SafeWeakSet = WeakSet;

// Safe iterators (simplified to native iterators)
const SafeArrayIterator = Array;
const SafeStringIterator = String;

module.exports = {
  // Constructors
  AggregateError, AggregateErrorPrototype, Array, ArrayBuffer, BigInt,
  Boolean, Date, DataView, Error, Function, Map, Number, Object, Promise,
  Proxy, RangeError, ReferenceError, RegExp, Set, String, SyntaxError,
  TypeError, URIError, WeakMap, WeakSet, Uint8Array, Int8Array, Uint16Array,
  Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array,
  BigInt64Array, BigUint64Array,
  globalThis: globalThis,

  // Array
  ArrayIsArray, ArrayPrototype, ArrayPrototypePush, ArrayPrototypePop,
  ArrayPrototypeJoin, ArrayPrototypeSlice, ArrayPrototypeMap,
  ArrayPrototypeFilter, ArrayPrototypeForEach, ArrayPrototypeIndexOf,
  ArrayPrototypeIncludes, ArrayPrototypeSort, ArrayPrototypeSplice,
  ArrayPrototypeUnshift, ArrayPrototypePushApply, ArrayPrototypeConcat,
  ArrayPrototypeFind, ArrayPrototypeFindIndex, ArrayPrototypeLastIndexOf,
  ArrayPrototypeReduce, ArrayPrototypeSome, ArrayPrototypeEvery,

  // Object
  ObjectPrototype, ObjectAssign, ObjectCreate, ObjectDefineProperty,
  ObjectDefineProperties, ObjectFreeze, ObjectSeal, ObjectIsExtensible,
  ObjectKeys, ObjectValues, ObjectEntries, ObjectGetPrototypeOf,
  ObjectSetPrototypeOf, ObjectGetOwnPropertyDescriptor,
  ObjectGetOwnPropertyNames, ObjectGetOwnPropertySymbols,
  ObjectGetOwnPropertyDescriptors, ObjectFromEntries, ObjectIs,
  ObjectPrototypeHasOwnProperty, ObjectPrototypeToString,
  ObjectPrototypeIsPrototypeOf, ObjectPrototypePropertyIsEnumerable,
  ObjectPrototypeValueOf,

  // Function
  FunctionPrototype, FunctionPrototypeCall, FunctionPrototypeBind,
  FunctionPrototypeToString, FunctionPrototypeSymbolHasInstance,

  // Array
  ArrayFrom: Array.from,
  ArrayOf: Array.of,

  // RegExp getters
  RegExpPrototypeGetSource: uncurryThis(Object.getOwnPropertyDescriptor(RegExpPrototype, 'source').get),
  RegExpPrototypeGetGlobal: uncurryThis(Object.getOwnPropertyDescriptor(RegExpPrototype, 'global').get),
  RegExpPrototypeGetIgnoreCase: uncurryThis(Object.getOwnPropertyDescriptor(RegExpPrototype, 'ignoreCase').get),
  RegExpPrototypeGetMultiline: uncurryThis(Object.getOwnPropertyDescriptor(RegExpPrototype, 'multiline').get),
  RegExpPrototypeGetDotAll: uncurryThis(Object.getOwnPropertyDescriptor(RegExpPrototype, 'dotAll').get),
  RegExpPrototypeGetUnicode: uncurryThis(Object.getOwnPropertyDescriptor(RegExpPrototype, 'unicode').get),
  RegExpPrototypeGetSticky: uncurryThis(Object.getOwnPropertyDescriptor(RegExpPrototype, 'sticky').get),
  RegExpPrototypeGetHasIndices: uncurryThis(Object.getOwnPropertyDescriptor(RegExpPrototype, 'hasIndices').get),

  // Symbol
  Symbol, SymbolDispose,
  SymbolPrototypeGetDescription: uncurryThis(Object.getOwnPropertyDescriptor(SymbolPrototype, 'description').get),
  SymbolReplace: Symbol.replace,
  SymbolSplit: Symbol.split,
  SymbolMatch: Symbol.match,
  SymbolMatchAll: Symbol.matchAll,
  SymbolSearch: Symbol.search,

  // WeakRef
  SafeWeakRef: WeakRef,

  // Reflect
  ReflectApply, ReflectConstruct, ReflectOwnKeys, ReflectGet, ReflectSet, ReflectGetPrototypeOf,

  // JSON
  JSONStringify, JSONParse,

  // Number
  NumberPrototype, NumberIsNaN, NumberIsFinite, NumberIsInteger,
  NumberIsSafeInteger, NumberParseFloat, NumberParseInt,
  NumberPrototypeToString, NumberPrototypeValueOf, NumberMAX_SAFE_INTEGER,
  NumberMIN_SAFE_INTEGER, NumberPOSITIVE_INFINITY, NumberNEGATIVE_INFINITY,
  NumberEPSILON,

  // Math
  MathAbs, MathFloor, MathMax, MathMin, MathRound, MathSqrt, MathTrunc,
  MathCeil, MathPow, MathLog, MathExp,

  // String
  StringPrototype, StringPrototypeCharCodeAt, StringPrototypeCodePointAt,
  StringPrototypeIndexOf, StringPrototypeLastIndexOf, StringPrototypeSlice,
  StringPrototypeSplit, StringPrototypeReplace, StringPrototypeReplaceAll,
  StringPrototypeIncludes, StringPrototypeStartsWith, StringPrototypeEndsWith,
  StringPrototypeRepeat, StringPrototypePadStart, StringPrototypePadEnd,
  StringPrototypeNormalize, StringPrototypeToLowerCase,
  StringPrototypeToUpperCase, StringPrototypeTrim, StringPrototypeTrimStart,
  StringPrototypeTrimEnd, StringPrototypeValueOf, StringPrototypeConcat,
  StringPrototypeSubstr, StringPrototypeAt,

  // BigInt
  BigIntPrototype, BigIntPrototypeValueOf, BigIntPrototypeToString,

  // Boolean
  BooleanPrototype, BooleanPrototypeValueOf, BooleanPrototypeToString,

  // Symbol
  SymbolPrototype, SymbolPrototypeToString, SymbolPrototypeValueOf,
  SymbolFor, SymbolKeyFor, SymbolIterator, SymbolToPrimitive,
  SymbolToStringTag, SymbolAsyncIterator, SymbolHasInstance,

  // Date
  DatePrototype, DatePrototypeGetTime, DatePrototypeToISOString,
  DatePrototypeToString,

  // RegExp
  RegExpPrototype, RegExpPrototypeExec, RegExpPrototypeToString,
  RegExpPrototypeTest, RegExpPrototypeSymbolReplace,
  RegExpPrototypeSymbolSplit, RegExpPrototypeSymbolMatch,
  RegExpPrototypeSymbolSearch,

  // Map / Set / WeakMap / WeakSet
  MapPrototype, MapPrototypeGet, MapPrototypeSet, MapPrototypeDelete,
  MapPrototypeHas, MapPrototypeEntries, MapPrototypeValues,
  MapPrototypeKeys, MapPrototypeClear, MapPrototypeGetSize,
  SetPrototype, SetPrototypeAdd, SetPrototypeDelete, SetPrototypeHas,
  SetPrototypeValues, SetPrototypeKeys, SetPrototypeEntries,
  SetPrototypeClear, SetPrototypeGetSize,
  WeakMapPrototype, WeakMapPrototypeGet, WeakMapPrototypeSet,
  WeakMapPrototypeDelete, WeakMapPrototypeHas,
  WeakSetPrototype, WeakSetPrototypeAdd, WeakSetPrototypeDelete,
  WeakSetPrototypeHas,

  // TypedArray / ArrayBuffer / DataView
  TypedArray, TypedArrayPrototype, TypedArrayPrototypeGetLength,
  TypedArrayPrototypeGetSymbolToStringTag, ArrayBufferPrototype,
  ArrayBufferPrototypeGetByteLength, DataViewPrototype,
  DataViewPrototypeGetByteLength,

  // Promise
  PromisePrototype, PromisePrototypeThen, PromisePrototypeCatch,
  PromisePrototypeFinally,

  // Error
  ErrorPrototype, ErrorPrototypeToString, ErrorCaptureStackTrace,

  // Error subclass prototypes
  TypeErrorPrototype, RangeErrorPrototype, SyntaxErrorPrototype,
  URIErrorPrototype,

  // Safe classes (Cork: native builtins)
  SafeSet, SafeMap, SafeWeakMap, SafeWeakSet,
  SafeArrayIterator, SafeStringIterator,

  // uncurryThis
  uncurryThis,
};
