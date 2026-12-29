import { Structure, type Box, type Vec3 } from './structure.js';
/** Ordered layers: later insertion wins; replacing an ID preserves its priority.
 * Inputs are copied. Mutate the result only through replace(); direct writes are not layers.
 */
export class Components {
  readonly world = new Structure();
  private layers = new Map<string, Structure>();
  /** Translate directly into the detached layer. Clip in destination coordinates. */
  replace(id: string, source: Structure | null, options: { offset?: Vec3; clip?: Box } = {}) {
    const previous = this.layers.get(id);
    if (!source && !previous) return 0;
    const { offset = [0, 0, 0], clip } = options;
    const snapshot = new Structure(false);
    if (source) {
      snapshot.paste(source, offset, clip);
      this.layers.set(id, snapshot);
    } else this.layers.delete(id);

    // Appending always wins. Intern on first use so palette and chunk ordering
    // stay identical to the general case, without allocating a coordinate set.
    if (!previous) {
      const ids = new Uint16Array(snapshot.palette.length);
      snapshot.forEach((x, y, z, index) => {
        const mapped = ids[index] || (ids[index] = this.world.intern(snapshot.palette[index]!));
        this.world.setId(x, y, z, mapped);
      });
      return snapshot.revision; // one change per non-VOID cell in a fresh layer
    }

    // The two sparse maps already encode the union: visit old cells first,
    // then only newly covered cells, preserving the original traversal order.
    const ordered = [...this.layers.values()].reverse();
    let affected = 0;
    const update = (x: number, y: number, z: number) => {
      affected++;
      for (const layer of ordered) {
        const index = layer.getId(x, y, z);
        if (!index) continue;
        this.world.set(x, y, z, layer.palette[index]);
        return;
      }
      this.world.setId(x, y, z, 0);
    };
    previous.forEach(update);
    snapshot.forEach((x, y, z) => {
      if (!previous.getId(x, y, z)) update(x, y, z);
    });
    return affected;
  }
  /** Detached metadata; callers cannot mutate stored snapshots through this API. */
  list() {
    return [...this.layers].map(([id, s]) => ({ id, ...s.inspect() }));
  }
  /** Recompose visible source layers in original priority order, including explicit air. */
  compose(options: { only?: readonly string[]; hide?: readonly string[] } = {}) {
    for (const id of [...(options.only ?? []), ...(options.hide ?? [])])
      if (!this.layers.has(id)) throw new Error(`Unknown component: ${id}`);
    const result = new Structure();
    for (const [id, layer] of this.layers) {
      if ((options.only && !options.only.includes(id)) || options.hide?.includes(id)) continue;
      result.paste(layer, [0, 0, 0]);
    }
    return result;
  }
  get snapshotCellBytes() {
    return [...this.layers.values()].reduce((n, s) => n + s.chunks.size * 8192, 0);
  }
}
