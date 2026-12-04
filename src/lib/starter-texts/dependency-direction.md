**Dependency direction** (starter version 2)

When a module imports from a module above it, or from one that imports it back, the two change together: a change to either reaches both, and every test that loads either. These rules keep the reach of each change small as the product grows.

**Measures.** These rules serve two measures, which the codebase pass reads and this product's Quality register targets: the largest group of modules that reach each other through imports, counting lazy ones, as a share of all modules; and propagation cost, the average share of the modules a change to one module can reach. Rules 1 and 2 keep the first at none. Rules 1, 3 and 4 keep the second small.

**Layers.** This product's layers are named here, lowest first, each with the paths it holds. At the least, name the model and the storage at the bottom and the entry points at the top. A module may import from its own layer and the layers below it.

### 1. No module imports from a layer above its own

> No module imports from a layer above its own.

### 2. No import cycle between modules

> No import cycle between modules, at load or through a lazy import, and a lazy import is for start-up cost, never to break a cycle.

No import cycle between modules, at load or through a lazy import. A lazy import is for start-up cost, never to break a cycle.

### 3. Code above hands in what code below needs

> Where code below needs something from above, the code above hands it in, as a parameter, a callback, or an interface declared below and set from above, and code below never reaches up for it.

Where code below needs something from above, the code above hands it in: a parameter, a callback, or an interface declared below and set from above. Code below never reaches up for it.

### 4. A type lives in the lowest module that needs it

> A type lives in the lowest module that needs it, so type-only imports point the same way.

### 5. The product's own check holds rules 1 to 4 on every landing

> The product's own check holds rules 1 to 4 on every landing, failing what a change adds and listing whatever breaks the rules today, each entry with why, which a change that clears an entry removes and a change that adds one explains.

The product's own check holds rules 1 to 4 on every landing. It fails what a change adds, an import or an entry, and reads figures such as the size of a cyclic group without holding them. Whatever breaks the rules today is listed in the check, each entry with why. A change that clears an entry removes it, and a change that adds one says why, for its review to read.

### 6. A listed module is never made worse

> A change that touches a listed module never makes it worse, and puts it right where the fix is small.
