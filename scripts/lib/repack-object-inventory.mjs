import { lstatSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';

// Bind a validated pinned inventory to the operation; caller-provided object
// arrays are discarded. Other operations need no local object graph.
export function bindObjectInventory(operation, request, inventory) {
  const { expectedObjects: _ignored, ...clean } = request;
  if (!['tag', 'draft', 'marketplace', 'marketplace-reviewed'].includes(operation)) return clean;
  const path = request.objectDirectory;
  if (typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path) throw Error('invalid object directory');
  let stat; try { stat = lstatSync(path); } catch { throw Error('invalid object directory'); }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('invalid object directory');
  if (inventory?.schema !== 1 || inventory.candidate !== request.candidate || inventory.commit !== request.commit || !Array.isArray(inventory.objects) || !inventory.objects.includes(request.commit) || inventory.objects.some(id => !/^[a-f0-9]{40}$/.test(id)) || new Set(inventory.objects).size !== inventory.objects.length) throw Error('object inventory identity mismatch');
  return { ...clean, expectedObjects: [...inventory.objects] };
}
