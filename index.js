const { EventEmitter } = require('events')

module.exports = class RoutingTable extends EventEmitter {
  constructor (id, opts) {
    if (!opts) opts = {}

    super()

    this.id = id
    this.k = opts.k || 20
    this.size = 0
    this.rows = new Array(id.length * 8)
    this._top = -1 // highest row index in use, so closest() can skip the empty tail
  }

  add (node) {
    const i = this._diff(node.id)

    let row = this.rows[i]

    if (!row) {
      row = this.rows[i] = new Row(this, i)
      if (i > this._top) this._top = i
      this.emit('row', row)
    }

    const len = row.nodes.length
    if (!row.add(node, this.k)) return false

    this.size += row.nodes.length - len
    return true
  }

  remove (id) {
    const i = this._diff(id)
    const row = this.rows[i]
    if (!row) return false
    if (!row.remove(id)) return false
    this.size--
    return true
  }

  get (id) {
    const i = this._diff(id)
    const row = this.rows[i]
    if (!row) return null
    return row.get(id)
  }

  has (id) {
    return this.get(id) !== null
  }

  random () {
    let n = (Math.random() * this.size) | 0

    for (let i = 0; i < this.rows.length; i++) {
      const r = this.rows[i]
      if (!r) continue
      if (n < r.nodes.length) return r.nodes[n]
      n -= r.nodes.length
    }

    return null
  }

  closest (id, k) {
    if (!k) k = this.k

    const result = []
    const d = this._diff(id)

    // Row i holds nodes that match this.id before bit i and differ from it at bit i.
    // If id also differs from this.id at bit i, those nodes are closer to id than every
    // node in a later row; if id matches this.id there, they are farther. So we take
    // the rows where id differs going up from d (all closer to id than we are), then
    // the rows where id matches going down from the top (all farther).

    // rows where id differs from this.id, closest first
    for (let i = d; i <= this._top && result.length < k; i++) {
      const row = this.rows[i]
      if (row && bitDiffers(id, this.id, i)) this._pushNodes(row, id, k, result)
    }

    // rows where id matches this.id, closest first
    for (let i = this._top; i >= 0 && result.length < k; i--) {
      const row = this.rows[i]
      if (row && !bitDiffers(id, this.id, i)) this._pushNodes(row, id, k, result)
    }

    return result
  }

  _pushNodes (row, id, k, result) {
    const nodes = row.nodes
    const start = result.length

    if (k - start >= nodes.length) {
      for (let j = 0; j < nodes.length; j++) result.push(nodes[j])
      return
    }

    // only some fit, and rows are sorted by id, not by distance to id, so insertion sort
    // the row into the tail of the result, dropping whatever falls off the end
    const offset = row.byteOffset

    for (let n = 0; n < nodes.length; n++) {
      const node = nodes[n]
      let j = result.length

      if (j < k) result.push(node)
      else if (compareDistance(node.id, result[--j].id, id, offset) >= 0) continue

      for (; j > start && compareDistance(node.id, result[j - 1].id, id, offset) < 0; j--) result[j] = result[j - 1]
      result[j] = node
    }
  }

  toArray () {
    return this.closest(this.id, Infinity)
  }

  _diff (id) {
    for (let i = 0; i < id.length; i++) {
      const a = id[i]
      const b = this.id[i]

      if (a !== b) return i * 8 + Math.clz32(a ^ b) - 24
    }

    return this.rows.length - 1
  }
}

class Row extends EventEmitter {
  constructor (table, index) {
    super()

    this.data = null // can be used be upstream for whatevs
    this.byteOffset = index >> 3
    this.index = index
    this.table = table
    this.nodes = []
  }

  add (node) {
    const id = node.id

    let l = 0
    let r = this.nodes.length - 1

    while (l <= r) {
      const m = (l + r) >> 1
      const c = this.compare(id, this.nodes[m].id)

      if (c === 0) {
        this.nodes[m] = node
        return true
      }

      if (c < 0) r = m - 1
      else l = m + 1
    }

    if (this.nodes.length >= this.table.k) {
      this.emit('full', node)
      return false
    }

    this.insert(l, node)
    return true
  }

  remove (id) {
    let l = 0
    let r = this.nodes.length - 1

    while (l <= r) {
      const m = (l + r) >> 1
      const c = this.compare(id, this.nodes[m].id)

      if (c === 0) {
        this.splice(m)
        return true
      }

      if (c < 0) r = m - 1
      else l = m + 1
    }

    return false
  }

  get (id) {
    let l = 0
    let r = this.nodes.length - 1

    while (l <= r) {
      const m = (l + r) >> 1
      const node = this.nodes[m]
      const c = this.compare(id, node.id)

      if (c === 0) return node
      if (c < 0) r = m - 1
      else l = m + 1
    }

    return null
  }

  insert (i, node) {
    this.nodes.push(node) // push node or null or whatevs, just trying to not be polymorphic
    for (let j = this.nodes.length - 1; j > i; j--) this.nodes[j] = this.nodes[j - 1]
    this.nodes[i] = node
    this.emit('add', node)
  }

  splice (i) {
    for (; i < this.nodes.length - 1; i++) this.nodes[i] = this.nodes[i + 1]
    this.emit('remove', this.nodes.pop())
  }

  // very likely they diverge after a couple of bytes so a simple impl, like this is prop fastest vs Buffer.compare
  compare (a, b) {
    for (let i = this.byteOffset; i < a.length; i++) {
      const ai = a[i]
      const bi = b[i]
      if (ai === bi) continue
      return ai < bi ? -1 : 1
    }
    return 0
  }
}

function bitDiffers (a, b, i) {
  const j = i >> 3
  return ((a[j] ^ b[j]) & (0x80 >> (i & 7))) !== 0
}

// nodes in the same row share their first `offset` bytes, so those bytes can't decide the order
function compareDistance (a, b, target, offset) {
  for (let i = offset; i < a.length; i++) {
    const ai = a[i] ^ target[i]
    const bi = b[i] ^ target[i]
    if (ai === bi) continue
    return ai < bi ? -1 : 1
  }
  return 0
}
