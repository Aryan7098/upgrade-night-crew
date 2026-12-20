# Fixture docs for the Scout tests

A runnable example:

```js
import { parse } from 'yaml'
console.log(parse('a: 1'))
```

A partial example with a placeholder:

```ts
import { stringify } from 'yaml'
const text = stringify(...)
```

Not JavaScript:

```sh
npm install yaml
```

```python
import yaml
```

JavaScript that does not use the package:

```js
import fs from 'node:fs'
fs.readFileSync('x.yml')
```

Steps:

1. Install the package.
   - Then, inside a nested list:

     ```javascript
     const YAML = require('yaml')
     YAML.parse('b: 2')
     ```

Spread syntax is not a placeholder:

~~~mjs title="spread.mjs"
import { parse } from 'yaml/util'
const options = { ...defaults }
parse('c: 3', options)
~~~
