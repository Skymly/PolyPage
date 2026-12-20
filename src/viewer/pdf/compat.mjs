// Both the viewer and its module worker run pdf.js in an extension realm.
// Chrome 116 lacks this API. Leave native implementations intact.
if (typeof Promise.withResolvers !== 'function') {
  Object.defineProperty(Promise, 'withResolvers', {
    configurable: true,
    writable: true,
    value: function withResolvers() {
      let resolve, reject;
      const promise = new this((fulfill, fail) => { resolve = fulfill; reject = fail; });
      return { promise, resolve, reject };
    },
  });
}
