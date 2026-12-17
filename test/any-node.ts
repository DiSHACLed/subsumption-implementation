import { type IShape, Shape } from '../lib/Shape';

/**
 * The shape, associated with the data as a ShEx shape is through a shape map: it describes any node of
 * that data (IShapeArgs.externalFocus). A SHACL shape without targets applies to no node on its own, so
 * tests about matching use this, rather than give each shape targets that select the nodes of the query,
 * such as node targets on its subjects.
 */
export function describingAnyNode(shape: IShape): IShape {
  return new Shape({
    name: shape.name,
    positivePredicates: shape.positivePredicates.map(predicate => shape.get(predicate) ?? predicate),
    negativePredicates: shape.negativePredicates.map(predicate => shape.get(predicate) ?? predicate),
    closed: shape.closed,
    oneOf: shape.oneOf,
    targets: shape.targets,
    externalFocus: true,
    ignoredProperties: shape.ignoredProperties,
    unsupported: shape.unsupported,
  });
}
