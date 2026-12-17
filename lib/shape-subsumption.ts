import type * as RDF from '@rdfjs/types';
import { RDFS } from './constant';
import { ContainmentResult, EmptyQueryError, type ShapeName } from './containment';
import type { UnsupportedConstruct } from './query';
import {
  ConstraintType,
  declaresTargets,
  type IConstraint,
  type IConstraintFacets,
  type IPredicate,
  type IShape,
  type IShapeTargets,
} from './Shape';

// An unbounded maximum count, as in ICardinality
const UNBOUNDED = -1;

/**
 * `rdfs:subClassOf` and `rdfs:subPropertyOf` statements that a client knows of, each as a pair of
 * IRIs: the subclass or subproperty first, then its superclass or superproperty.
 */
export interface IHierarchy {
  subClassOf?: Iterable<readonly [string, string]>;
  subPropertyOf?: Iterable<readonly [string, string]>;
}

/**
 * The hierarchy that the `rdfs:subClassOf` and `rdfs:subPropertyOf` quads between IRIs state.
 */
export function hierarchyFromQuads(quads: Iterable<RDF.Quad>): IHierarchy {
  const subClassOf: [string, string][] = [];
  const subPropertyOf: [string, string][] = [];
  for (const { subject, predicate, object } of quads) {
    if (subject.termType !== 'NamedNode' || object.termType !== 'NamedNode') {
      continue;
    }
    if (predicate.value === RDFS.subClassOf) {
      subClassOf.push([subject.value, object.value]);
    } else if (predicate.value === RDFS.subPropertyOf) {
      subPropertyOf.push([subject.value, object.value]);
    }
  }
  return { subClassOf, subPropertyOf };
}

/**
 * The input of the shape-shape subsumption algorithm.
 */
export interface IShapeSubsumptionArg {
  // the shapes whose constraints the data must satisfy
  requiredShapes: IShape[];
  // the shapes that describe the data
  providedShapes: IShape[];
  // further shapes in which the sh:node references of the required shapes resolve
  requiredLinkedShapes?: IShape[] | Map<string, IShape>;
  // further shapes in which the sh:node references of the provided shapes resolve
  providedLinkedShapes?: IShape[] | Map<string, IShape>;
  // the subclasses and subproperties that the client knows of
  hierarchy?: IHierarchy;
}

/**
 * What a provided shape leaves of a shape constraint of a required shape: `met` when all its data
 * satisfies the constraint, `excluded` when none of its data does, `possible` when it declares what
 * the constraint is about without deciding it, and `unknown` when it says nothing about it.
 */
export type ConstraintOutcome = 'met' | 'possible' | 'excluded' | 'unknown';

/**
 * The outcome of one shape constraint of a required shape.
 */
export interface IShapeConstraintOutcome {
  // a positive or negative property constraint, the closedness of the shape, one of its disjunctions,
  // or the constraints outside the supported profile, which count as one constraint
  kind: 'property' | 'negative' | 'closed' | 'disjunction' | 'unsupported';
  // the predicate of a property constraint or negative property constraint
  predicate?: string;
  outcome: ConstraintOutcome;
}

/**
 * The result of one required shape.
 */
export interface IRequiredShapeResult {
  result: ContainmentResult;
  // the provided shape that gave the result; absent when no provided shape corresponds
  providedShape?: ShapeName;
  // the outcome of each shape constraint for that provided shape; empty when there is none
  constraints: IShapeConstraintOutcome[];
}

/**
 * The result of the shape-shape subsumption algorithm.
 */
export interface IShapeSubsumptionResult {
  // the least favourable result among the required shapes
  result: ContainmentResult;
  // the result of each required shape with targets
  requiredShapes: Map<ShapeName, IRequiredShapeResult>;
  /**
   * Constructs of the required shapes, or of the shapes they reach through sh:node, outside the
   * supported profile. Each counts as a possible constraint, so a required shape that has one is
   * never contained. Those of provided shapes are ignored: that only widens the data they admit.
   */
  unsupported?: UnsupportedConstruct[];
}

/**
 * Raised when no required shape has targets. A SHACL shape without targets applies to no node on its
 * own, so the data is asked for nothing and no relevance degree can be assigned.
 */
export class NoRequiredShapeError extends EmptyQueryError {
  public constructor(message: string) {
    super(message);
    this.name = 'NoRequiredShapeError';
  }
}

/**
 * The shape-shape subsumption algorithm: to what degree the data that the provided shapes describe
 * satisfies the constraints of the required shapes. Shapes are paired by their targets, up to the
 * hierarchy; shapes without targets are ignored, but still resolve sh:node references. Each shape
 * constraint of a required shape is met, possible or excluded by a corresponding provided shape, which
 * classifies the pair; a required shape takes the most favourable result among its pairs, and the
 * result is the least favourable among the required shapes.
 * @throws {NoRequiredShapeError} when no required shape has targets
 */
export function solveShapeSubsumption({
  requiredShapes,
  providedShapes,
  requiredLinkedShapes,
  providedLinkedShapes,
  hierarchy,
}: IShapeSubsumptionArg): IShapeSubsumptionResult {
  const required = requiredShapes.filter(shape => declaresTargets(shape.targets));
  const provided = providedShapes.filter(shape => declaresTargets(shape.targets));
  if (required.length === 0) {
    throw new NoRequiredShapeError(
      'no required shape has targets, so the data is asked for nothing and no relevance degree can be assigned',
    );
  }

  const comparison = new ShapeComparison(
    indexShapes(requiredShapes, requiredLinkedShapes),
    indexShapes(providedShapes, providedLinkedShapes),
    new SubRelation(hierarchy?.subClassOf),
    new SubRelation(hierarchy?.subPropertyOf),
  );

  const results = new Map<ShapeName, IRequiredShapeResult>();
  let aggregate = ContainmentResult.CONTAINED;
  for (const requiredShape of required) {
    let best: IRequiredShapeResult = { result: ContainmentResult.WEAKLY_REJECTED, constraints: [] };
    for (const providedShape of provided) {
      if (!comparison.corresponds(providedShape.targets, requiredShape.targets)) {
        continue;
      }
      const pair = comparison.classify(providedShape, requiredShape);
      if (best.providedShape === undefined || pair.result < best.result) {
        best = { ...pair, providedShape: providedShape.name };
      }
    }
    results.set(requiredShape.name, best);
    aggregate = Math.max(aggregate, best.result);
  }

  const unsupported = comparison.unsupportedOf(required);
  return {
    result: aggregate,
    requiredShapes: results,
    ...unsupported.length > 0 ? { unsupported } : {},
  };
}

function indexShapes(shapes: IShape[], linkedShapes?: IShape[] | Map<string, IShape>): Map<string, IShape> {
  const index = new Map<string, IShape>();
  for (const shape of linkedShapes instanceof Map ? linkedShapes.values() : linkedShapes ?? []) {
    index.set(shape.name, shape);
  }
  for (const shape of shapes) {
    index.set(shape.name, shape);
  }
  return index;
}

/**
 * A reflexive and transitive relation, such as being a subclass, from the statements of a hierarchy.
 */
class SubRelation {
  private readonly parents = new Map<string, Set<string>>();
  private readonly ancestors = new Map<string, Set<string>>();

  public constructor(statements?: Iterable<readonly [string, string]>) {
    for (const [sub, sup] of statements ?? []) {
      let parents = this.parents.get(sub);
      if (parents === undefined) {
        parents = new Set();
        this.parents.set(sub, parents);
      }
      parents.add(sup);
    }
  }

  // whether `sub` is `sup`, or the statements relate them through a chain
  public holds(sub: string, sup: string): boolean {
    return sub === sup || this.ancestorsOf(sub).has(sup);
  }

  private ancestorsOf(node: string): Set<string> {
    let ancestors = this.ancestors.get(node);
    if (ancestors === undefined) {
      ancestors = new Set();
      const queue = [node];
      while (queue.length > 0) {
        for (const parent of this.parents.get(queue.pop()!) ?? []) {
          if (!ancestors.has(parent)) {
            ancestors.add(parent);
            queue.push(parent);
          }
        }
      }
      this.ancestors.set(node, ancestors);
    }
    return ancestors;
  }
}

/**
 * A normalized shape, without the implied property constraints of its targets: the shape-shape
 * algorithm pairs shapes by their targets instead.
 */
interface IShapeView {
  shape: IShape;
  // the property constraints on each predicate: those of the body, and of a branch merged into it
  constraints: Map<string, IPredicate[]>;
  negatives: Set<string>;
  // the declared predicates: those of the body, of the ignored properties, and of the branches
  declared: Set<string>;
  closed: boolean;
}

const VIEWS = new WeakMap<IShape, IShapeView>();

function viewOf(shape: IShape): IShapeView {
  let view = VIEWS.get(shape);
  if (view === undefined) {
    const constraints = new Map<string, IPredicate[]>();
    for (const name of shape.positivePredicates) {
      constraints.set(name, [shape.get(name) ?? { name }]);
    }
    // ignored properties count as optional property constraints that leave their values unrestricted
    for (const name of shape.ignoredProperties) {
      if (!constraints.has(name)) {
        constraints.set(name, [{ name, cardinality: { min: 0, max: UNBOUNDED } }]);
      }
    }
    const declared = new Set(constraints.keys());
    for (const branch of shape.oneOf.flat()) {
      for (const predicate of branch) {
        declared.add(predicate.name);
      }
    }
    view = { shape, constraints, negatives: new Set(shape.negativePredicates), declared, closed: shape.closed };
    VIEWS.set(shape, view);
  }
  return view;
}

/** The view of a provided shape together with one branch of one of its disjunctions. */
function withBranch(view: IShapeView, branch: IPredicate[]): IShapeView {
  const constraints = new Map(view.constraints);
  for (const predicate of branch) {
    constraints.set(predicate.name, [...constraints.get(predicate.name) ?? [], predicate]);
  }
  return { ...view, constraints };
}

function minimumCount(conjuncts: IPredicate[]): number {
  return Math.max(0, ...conjuncts.map(predicate => predicate.cardinality?.min ?? 0));
}

function maximumCount(conjuncts: IPredicate[]): number {
  const bounded = conjuncts
    .map(predicate => predicate.cardinality?.max ?? UNBOUNDED)
    .filter(max => max !== UNBOUNDED);
  return bounded.length > 0 ? Math.min(...bounded) : UNBOUNDED;
}

// P admits no value for a predicate when it forbids it, or is closed and does not declare it
function admitsNoValue(view: IShapeView, predicate: string): boolean {
  return view.negatives.has(predicate) || (view.closed && !view.declared.has(predicate));
}

/** One shape constraint of a required shape. */
type ShapeConstraint =
  | { kind: 'property', predicate: IPredicate }
  | { kind: 'negative', predicate: string }
  | { kind: 'closed' }
  | { kind: 'disjunction', branches: IPredicate[][] }
  | { kind: 'unsupported' };

function shapeConstraintsOf(view: IShapeView): ShapeConstraint[] {
  const { shape } = view;
  const constraints: ShapeConstraint[] = [];
  for (const conjuncts of view.constraints.values()) {
    for (const predicate of conjuncts) {
      constraints.push({ kind: 'property', predicate });
    }
  }
  for (const predicate of view.negatives) {
    constraints.push({ kind: 'negative', predicate });
  }
  if (view.closed) {
    constraints.push({ kind: 'closed' });
  }
  for (const branches of shape.oneOf) {
    constraints.push({ kind: 'disjunction', branches });
  }
  if (shape.unsupported.length > 0) {
    constraints.push({ kind: 'unsupported' });
  }
  return constraints;
}

/**
 * The comparison of provided shapes with required shapes, which caches whether a provided shape
 * meets every shape constraint of a required one, so that sh:node references compare once, and
 * cyclic references terminate.
 */
class ShapeComparison {
  // whether a provided shape (first in the key) meets every shape constraint of a required shape
  private readonly containment = new Map<string, boolean>();
  // the pairs compared since the comparison that is being solved started
  private readonly pending: [IShape, IShape][] = [];
  private solving = false;

  public constructor(
    private readonly requiredIndex: Map<string, IShape>,
    private readonly providedIndex: Map<string, IShape>,
    private readonly classes: SubRelation,
    private readonly properties: SubRelation,
  ) {}

  /**
   * Whether a provided shape and a required shape describe nodes in common: a target of the one and a
   * target of the other select the same node, or classes or properties that are one a subclass or
   * subproperty of the other.
   */
  public corresponds(provided: IShapeTargets, required: IShapeTargets): boolean {
    const related = (relation: SubRelation, ours: string[], theirs: string[]): boolean =>
      ours.some(one => theirs.some(other => relation.holds(one, other) || relation.holds(other, one)));
    return provided.nodes.some(node => required.nodes.includes(node)) ||
      related(this.classes, provided.classes, required.classes) ||
      related(this.properties, provided.subjectsOf, required.subjectsOf) ||
      related(this.properties, provided.objectsOf, required.objectsOf);
  }

  /** Step 3: classify a provided shape against a corresponding required shape. */
  public classify(provided: IShape, required: IShape): { result: ContainmentResult, constraints: IShapeConstraintOutcome[] } {
    const providedView = viewOf(provided);
    const requiredView = viewOf(required);
    const constraints = shapeConstraintsOf(requiredView).map(constraint => ({
      kind: constraint.kind,
      ...constraint.kind === 'property' ? { predicate: constraint.predicate.name } : {},
      ...constraint.kind === 'negative' ? { predicate: constraint.predicate } : {},
      outcome: this.outcome(constraint, providedView, requiredView),
    }));
    const outcomes = constraints.map(({ outcome }) => outcome);
    let result: ContainmentResult;
    if (outcomes.every(outcome => outcome === 'met')) {
      result = ContainmentResult.CONTAINED;
    } else if (contradicts(providedView, requiredView)) {
      result = ContainmentResult.REJECTED;
    } else {
      const matched = outcomes.some(outcome => outcome === 'met' || outcome === 'possible');
      const excluded = outcomes.includes('excluded');
      if (matched) {
        result = excluded ? ContainmentResult.UNALINGED : ContainmentResult.ALIGNED;
      } else {
        result = excluded ? ContainmentResult.REJECTED : ContainmentResult.WEAKLY_REJECTED;
      }
    }
    return { result, constraints };
  }

  /** The constructs outside the supported profile of the required shapes and the shapes they reach. */
  public unsupportedOf(required: IShape[]): UnsupportedConstruct[] {
    const unsupported = new Set<UnsupportedConstruct>();
    const visited = new Set<string>();
    const queue = [...required];
    while (queue.length > 0) {
      const shape = queue.pop()!;
      if (visited.has(shape.name)) {
        continue;
      }
      visited.add(shape.name);
      for (const construct of shape.unsupported) {
        unsupported.add(construct);
      }
      for (const name of shape.getLinkedShapeIri()) {
        const linked = this.requiredIndex.get(name);
        if (linked !== undefined) {
          queue.push(linked);
        }
      }
    }
    return Array.from(unsupported);
  }

  /**
   * What P leaves of a shape constraint of R. A constraint that P does not meet is still met when P
   * has a disjunction each branch of which, together with the rest of P, meets it.
   */
  private outcome(constraint: ShapeConstraint, provided: IShapeView, required: IShapeView): ConstraintOutcome {
    const outcome = this.directOutcome(constraint, provided, required);
    if (outcome === 'met') {
      return outcome;
    }
    const metByEveryBranch = provided.shape.oneOf.some(branches => branches.length > 0 && branches
      .every(branch => this.directOutcome(constraint, withBranch(provided, branch), required) === 'met'));
    return metByEveryBranch ? 'met' : outcome;
  }

  private directOutcome(constraint: ShapeConstraint, provided: IShapeView, required: IShapeView): ConstraintOutcome {
    switch (constraint.kind) {
      case 'property':
        return this.propertyOutcome(constraint.predicate, provided);
      case 'negative':
        if (admitsNoValue(provided, constraint.predicate)) {
          return 'met';
        }
        return minimumCount(provided.constraints.get(constraint.predicate) ?? []) >= 1 ? 'excluded' : 'unknown';
      case 'closed':
        if (provided.closed && Array.from(provided.declared).every(predicate => required.declared.has(predicate))) {
          return 'met';
        }
        for (const [predicate, conjuncts] of provided.constraints) {
          if (minimumCount(conjuncts) >= 1 && !required.declared.has(predicate)) {
            return 'excluded';
          }
        }
        return 'unknown';
      case 'disjunction': {
        const outcomes = constraint.branches.map(branch => branch.map(predicate => this.propertyOutcome(predicate, provided)));
        if (outcomes.some(branch => branch.every(outcome => outcome === 'met'))) {
          return 'met';
        }
        return outcomes.every(branch => branch.includes('excluded')) ? 'excluded' : 'possible';
      }
      case 'unsupported':
        return 'possible';
    }
  }

  /** What P leaves of a positive property constraint of R. */
  private propertyOutcome(constraint: IPredicate, provided: IShapeView): ConstraintOutcome {
    const min = constraint.cardinality?.min ?? 0;
    const max = constraint.cardinality?.max ?? UNBOUNDED;
    const noValue = admitsNoValue(provided, constraint.name);
    const conjuncts = provided.constraints.get(constraint.name) ?? [];
    const providedMax = maximumCount(conjuncts);

    const minimumMet = min === 0 || minimumCount(conjuncts) >= min;
    const maximumMet = max === UNBOUNDED || noValue || (providedMax !== UNBOUNDED && providedMax <= max);
    const objectMet = constraint.constraint === undefined || noValue || this.entails(conjuncts, constraint.constraint);
    if (minimumMet && maximumMet && objectMet) {
      return 'met';
    }
    if (min >= 1 && (
      noValue ||
      (providedMax !== UNBOUNDED && providedMax < min) ||
      otherDatatype(conjuncts, constraint.constraint) ||
      disjointBounds(conjuncts, constraint.constraint))) {
      return 'excluded';
    }
    return provided.declared.has(constraint.name) ? 'possible' : 'unknown';
  }

  /** Whether the object constraints of the conjuncts of P imply an object constraint of R. */
  private entails(conjuncts: IPredicate[], constraint: IConstraint): boolean {
    const objectConstraints = conjuncts
      .map(predicate => predicate.constraint)
      .filter((value): value is IConstraint => value !== undefined);
    const ofType = (type: ConstraintType): IConstraint[] => objectConstraints.filter(other => other.type === type);
    switch (constraint.type) {
      case ConstraintType.DATATYPE:
        return ofType(ConstraintType.DATATYPE).some(other => isSubset(other.value, constraint.value)) &&
          facetsEntailed(ofType(ConstraintType.DATATYPE), constraint);
      case ConstraintType.CLASS:
        // a value among IRIs, compared by IRI
        return ofType(ConstraintType.CLASS).some(other => isSubset(other.value, constraint.value));
      case ConstraintType.INSTANCE:
        return Array.from(constraint.value).every(required => ofType(ConstraintType.INSTANCE)
          .some(other => Array.from(other.value).some(provided => this.classes.holds(provided, required))));
      case ConstraintType.SHAPE:
        return Array.from(constraint.value).every(required => ofType(ConstraintType.SHAPE)
          .some(other => Array.from(other.value).some(provided => this.referenceContained(provided, required))));
    }
  }

  /**
   * Whether the provided shape reached through sh:node meets every shape constraint of the required
   * shape reached through sh:node. Targets play no part here, as in SHACL.
   */
  private referenceContained(providedName: string, requiredName: string): boolean {
    const provided = this.providedIndex.get(providedName);
    const required = this.requiredIndex.get(requiredName);
    return provided !== undefined && required !== undefined && this.contained(provided, required);
  }

  /**
   * Whether P meets every shape constraint of R, as the greatest relation in which each pair meets
   * the constraints of R given the pairs that its sh:node references lead to: a pair reached again
   * while it is being compared counts as contained until a constraint that it does not meet refutes it.
   */
  private contained(provided: IShape, required: IShape): boolean {
    const key = `${provided.name}\u0000${required.name}`;
    const known = this.containment.get(key);
    if (known !== undefined) {
      return known;
    }
    this.containment.set(key, true);
    this.pending.push([provided, required]);
    if (this.solving) {
      return true;
    }
    this.solving = true;
    try {
      const pairs: [IShape, IShape][] = [];
      let changed = true;
      while (changed) {
        changed = false;
        pairs.push(...this.pending.splice(0));
        for (const [providedShape, requiredShape] of pairs) {
          const pairKey = `${providedShape.name}\u0000${requiredShape.name}`;
          if (this.containment.get(pairKey) === true && !this.meetsAll(providedShape, requiredShape)) {
            this.containment.set(pairKey, false);
            changed = true;
          }
        }
        changed = changed || this.pending.length > 0;
      }
    } finally {
      this.solving = false;
    }
    return this.containment.get(key)!;
  }

  private meetsAll(provided: IShape, required: IShape): boolean {
    const providedView = viewOf(provided);
    const requiredView = viewOf(required);
    return shapeConstraintsOf(requiredView)
      .every(constraint => this.outcome(constraint, providedView, requiredView) === 'met');
  }
}

/**
 * P contradicts R when it forbids, through a negative property constraint, a predicate that R
 * requires, or requires a predicate that R forbids: the two shapes have no node in common.
 */
function contradicts(provided: IShapeView, required: IShapeView): boolean {
  for (const [predicate, conjuncts] of required.constraints) {
    if (minimumCount(conjuncts) >= 1 && provided.negatives.has(predicate)) {
      return true;
    }
  }
  return Array.from(required.negatives)
    .some(predicate => minimumCount(provided.constraints.get(predicate) ?? []) >= 1);
}

function isSubset(values: Set<string>, of: Set<string>): boolean {
  return Array.from(values).every(value => of.has(value));
}

/** Whether P gives the values another datatype than the datatype constraint of R allows. */
function otherDatatype(conjuncts: IPredicate[], constraint?: IConstraint): boolean {
  return constraint?.type === ConstraintType.DATATYPE && conjuncts.some(({ constraint: other }) =>
    other?.type === ConstraintType.DATATYPE && Array.from(other.value).every(datatype => !constraint.value.has(datatype)));
}

/** Whether each numeric bound and pattern of R is implied by one of P in the same direction. */
function facetsEntailed(provided: IConstraint[], required: IConstraintFacets): boolean {
  const some = (test: (facets: IConstraintFacets) => boolean): boolean => provided.some(test);
  const { minInclusive, minExclusive, maxInclusive, maxExclusive, pattern } = required;
  return (minInclusive === undefined || some(facets =>
      (facets.minInclusive !== undefined && facets.minInclusive >= minInclusive) ||
      (facets.minExclusive !== undefined && facets.minExclusive >= minInclusive))) &&
    (minExclusive === undefined || some(facets =>
      (facets.minExclusive !== undefined && facets.minExclusive >= minExclusive) ||
      (facets.minInclusive !== undefined && facets.minInclusive > minExclusive))) &&
    (maxInclusive === undefined || some(facets =>
      (facets.maxInclusive !== undefined && facets.maxInclusive <= maxInclusive) ||
      (facets.maxExclusive !== undefined && facets.maxExclusive <= maxInclusive))) &&
    (maxExclusive === undefined || some(facets =>
      (facets.maxExclusive !== undefined && facets.maxExclusive <= maxExclusive) ||
      (facets.maxInclusive !== undefined && facets.maxInclusive < maxExclusive))) &&
    (pattern === undefined || some(facets => facets.pattern === pattern && (facets.flags ?? '') === (required.flags ?? '')));
}

interface IBound {
  value: number;
  inclusive: boolean;
}

/** The interval that the numeric bounds of some constraints leave, as lower and upper bounds. */
function interval(constraints: IConstraintFacets[]): { lower?: IBound, upper?: IBound } {
  let lower: IBound | undefined;
  let upper: IBound | undefined;
  const raise = (bound: IBound): void => {
    if (lower === undefined || bound.value > lower.value || (bound.value === lower.value && !bound.inclusive)) {
      lower = bound;
    }
  };
  const lowerTo = (bound: IBound): void => {
    if (upper === undefined || bound.value < upper.value || (bound.value === upper.value && !bound.inclusive)) {
      upper = bound;
    }
  };
  for (const facets of constraints) {
    if (facets.minInclusive !== undefined) {
      raise({ value: facets.minInclusive, inclusive: true });
    }
    if (facets.minExclusive !== undefined) {
      raise({ value: facets.minExclusive, inclusive: false });
    }
    if (facets.maxInclusive !== undefined) {
      lowerTo({ value: facets.maxInclusive, inclusive: true });
    }
    if (facets.maxExclusive !== undefined) {
      lowerTo({ value: facets.maxExclusive, inclusive: false });
    }
  }
  return { lower, upper };
}

/** Whether the numeric bounds of P and of R leave no value in common. */
function disjointBounds(conjuncts: IPredicate[], constraint?: IConstraint): boolean {
  if (constraint?.type !== ConstraintType.DATATYPE) {
    return false;
  }
  const provided = conjuncts
    .map(predicate => predicate.constraint)
    .filter((value): value is IConstraint => value?.type === ConstraintType.DATATYPE);
  if (provided.length === 0) {
    return false;
  }
  const { lower, upper } = interval([...provided, constraint]);
  if (lower === undefined || upper === undefined) {
    return false;
  }
  return lower.value > upper.value || (lower.value === upper.value && !(lower.inclusive && upper.inclusive));
}
