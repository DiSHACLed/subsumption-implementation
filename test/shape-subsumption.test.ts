import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import * as N3 from 'n3';
import { ContainmentResult, EmptyQueryError } from '../lib/containment';
import { shaclShapeFromQuads } from '../lib/shacl';
import { shexShapeFromQuads } from '../lib/shex';
import type { IShape } from '../lib/Shape';
import {
  hierarchyFromQuads,
  NoRequiredShapeError,
  solveShapeSubsumption,
  type IHierarchy,
  type IShapeSubsumptionArg,
} from '../lib/shape-subsumption';

// Each test states what the shape-shape subsumption algorithm of the subsumption specification prescribes.

const PREFIXES = `@prefix sh: <http://www.w3.org/ns/shacl#> . @prefix ex: <http://example.org/> .
    @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
    @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .`;

async function shapesOf(ttl: string, ...names: string[]): Promise<IShape[]> {
  const quads = new N3.Parser().parse(`${PREFIXES} ${ttl}`);
  return Promise.all(names.map(async name => {
    const shape = await shaclShapeFromQuads(quads, `http://example.org/${name}`);
    if (shape instanceof Error) {
      throw shape;
    }
    return shape;
  }));
}

function hierarchy(ttl: string): IHierarchy {
  return hierarchyFromQuads(new N3.Parser().parse(`${PREFIXES} ${ttl}`));
}

function result(required: IShape[], provided: IShape[], rest: Partial<IShapeSubsumptionArg> = {}): ContainmentResult {
  return solveShapeSubsumption({ requiredShapes: required, providedShapes: provided, ...rest }).result;
}

const ADDRESS_IN = `ex:AddressIn a sh:NodeShape ; sh:targetClass ex:Address ;
    sh:property [ sh:path ex:streetAddress ; sh:datatype xsd:string ; sh:minCount 1 ],
                [ sh:path ex:postalCode ; sh:minCount 1 ] .`;

describe('the example of the specification', () => {
  const addressOut = (variation: string): string => `ex:AddressOut a sh:NodeShape ; ${variation} .`;

  it('should align a provided shape that declares a required property without requiring it', async () => {
    const [required, provided] = await shapesOf(`${ADDRESS_IN} ${addressOut(`sh:targetClass ex:Address ;
      sh:property [ sh:path ex:streetAddress ; sh:datatype xsd:string ; sh:minCount 1 ],
                  [ sh:path ex:postalCode ; sh:datatype xsd:string ]`)}`, 'AddressIn', 'AddressOut');
    const report = solveShapeSubsumption({ requiredShapes: [required], providedShapes: [provided] });
    expect(report.result).toBe(ContainmentResult.ALIGNED);
    const shapeResult = report.requiredShapes.get('http://example.org/AddressIn')!;
    expect(shapeResult.providedShape).toBe('http://example.org/AddressOut');
    expect(shapeResult.constraints).toStrictEqual([
      { kind: 'property', predicate: 'http://example.org/streetAddress', outcome: 'met' },
      { kind: 'property', predicate: 'http://example.org/postalCode', outcome: 'possible' },
    ]);
  });

  it('should contain a provided shape that requires the property too', async () => {
    const [required, provided] = await shapesOf(`${ADDRESS_IN} ${addressOut(`sh:targetClass ex:Address ;
      sh:property [ sh:path ex:streetAddress ; sh:datatype xsd:string ; sh:minCount 1 ],
                  [ sh:path ex:postalCode ; sh:datatype xsd:string ; sh:minCount 1 ]`)}`, 'AddressIn', 'AddressOut');
    expect(result([required], [provided])).toBe(ContainmentResult.CONTAINED);
  });

  it('should leave unaligned a closed provided shape without the property', async () => {
    const [required, provided] = await shapesOf(`${ADDRESS_IN} ${addressOut(`sh:targetClass ex:Address ; sh:closed true ;
      sh:property [ sh:path ex:streetAddress ; sh:datatype xsd:string ; sh:minCount 1 ]`)}`, 'AddressIn', 'AddressOut');
    expect(result([required], [provided])).toBe(ContainmentResult.UNALINGED);
  });

  it('should reject a provided shape that forbids a required property', async () => {
    const [required, provided] = await shapesOf(`${ADDRESS_IN} ${addressOut(`sh:targetClass ex:Address ;
      sh:not [ sh:path ex:streetAddress ; sh:minCount 1 ] ;
      sh:property [ sh:path ex:postalCode ; sh:datatype xsd:string ]`)}`, 'AddressIn', 'AddressOut');
    expect(result([required], [provided])).toBe(ContainmentResult.REJECTED);
  });

  it('should weakly reject a required shape that no provided shape corresponds to', async () => {
    const [required, provided] = await shapesOf(`${ADDRESS_IN} ${addressOut(`sh:targetClass ex:Place ;
      sh:property [ sh:path ex:streetAddress ; sh:datatype xsd:string ; sh:minCount 1 ]`)}`, 'AddressIn', 'AddressOut');
    const report = solveShapeSubsumption({ requiredShapes: [required], providedShapes: [provided] });
    expect(report.result).toBe(ContainmentResult.WEAKLY_REJECTED);
    expect(report.requiredShapes.get('http://example.org/AddressIn')).toStrictEqual({
      result: ContainmentResult.WEAKLY_REJECTED,
      constraints: [],
    });
  });
});

describe('the examples of the annotation specification', () => {
  const GEOCODER = `
    ex:AddressShape a sh:NodeShape ; sh:targetClass ex:Address ;
      sh:property [ sh:path ex:streetAddress ; sh:datatype xsd:string ; sh:minCount 1 ],
                  [ sh:path ex:postalCode ; sh:datatype xsd:string ; sh:minCount 1 ] .
    ex:PlaceShape a sh:NodeShape ; sh:targetClass ex:Place ;
      sh:property [ sh:path ex:latitude ; sh:datatype xsd:decimal ; sh:minCount 1 ],
                  [ sh:path ex:longitude ; sh:datatype xsd:decimal ; sh:minCount 1 ],
                  [ sh:path ex:address ; sh:node ex:AddressShape ; sh:minCount 1 ] .
    ex:MyPlaceShape a sh:NodeShape ; sh:targetClass ex:Place ;
      sh:property [ sh:path ex:latitude ; sh:minCount 1 ], [ sh:path ex:address ; sh:node ex:MyAddressShape ; sh:minCount 1 ] .
    ex:MyAddressShape a sh:NodeShape ; sh:property [ sh:path ex:postalCode ; sh:minCount 1 ] .
    ex:MyStreetShape a sh:NodeShape ; sh:targetClass ex:Address ;
      sh:property [ sh:path ex:streetAddress ; sh:datatype xsd:string ; sh:minCount 1 ] .`;

  it('should contain the output of the geocoder, resolving its sh:node reference among all its shapes (Example 4)', async () => {
    const [address, place, myPlace, myAddress] = await shapesOf(GEOCODER, 'AddressShape', 'PlaceShape', 'MyPlaceShape', 'MyAddressShape');
    const withAllShapes = {
      requiredShapes: [myPlace],
      requiredLinkedShapes: [myAddress],
      providedShapes: [place],
      providedLinkedShapes: [address],
    };
    expect(solveShapeSubsumption(withAllShapes).result).toBe(ContainmentResult.CONTAINED);
    // with ex:AddressShape discarded along with its relationship, the reference does not resolve
    expect(solveShapeSubsumption({ ...withAllShapes, providedLinkedShapes: [] }).result).toBe(ContainmentResult.ALIGNED);
  });

  it('should align the input of the geocoder with addresses that only carry a street address (Example 5)', async () => {
    const [address, myStreet] = await shapesOf(GEOCODER, 'AddressShape', 'MyStreetShape');
    expect(result([address], [myStreet])).toBe(ContainmentResult.ALIGNED);
    // the direction of hydra:expects would wrongly contain them
    expect(result([myStreet], [address])).toBe(ContainmentResult.CONTAINED);
  });
});

describe('shapes without targets', () => {
  it('should give no result when no required shape has targets', async () => {
    const [required, provided] = await shapesOf(`
      ex:R a sh:NodeShape ; sh:property [ sh:path ex:name ; sh:minCount 1 ] .
      ex:P a sh:NodeShape ; sh:targetClass ex:Person ; sh:property [ sh:path ex:name ; sh:minCount 1 ] .`, 'R', 'P');
    expect(() => result([required], [provided])).toThrow(NoRequiredShapeError);
    expect(() => result([required], [provided])).toThrow(EmptyQueryError);
  });

  it('should ignore a provided shape without targets, whatever it requires', async () => {
    const [required, provided] = await shapesOf(`
      ex:R a sh:NodeShape ; sh:targetClass ex:Person ; sh:property [ sh:path ex:name ; sh:minCount 1 ] .
      ex:P a sh:NodeShape ; sh:closed true ; sh:property [ sh:path ex:age ; sh:minCount 1 ] .`, 'R', 'P');
    expect(result([required], [provided])).toBe(ContainmentResult.WEAKLY_REJECTED);
  });

  it('should ignore a ShEx shape, which has no targets', async () => {
    const shex = await shexShapeFromQuads(
      new N3.Parser().parse(readFileSync('./test/shape/shex_shape_one_property.ttl').toString()), 'http:exemple.ca/foo');
    if (shex instanceof Error) {
      throw shex;
    }
    expect(shex.externalFocus).toBe(true);
    const [required] = await shapesOf('ex:R a sh:NodeShape ; sh:targetClass ex:Person ; sh:property [ sh:path ex:state ] .', 'R');
    expect(result([required], [shex])).toBe(ContainmentResult.WEAKLY_REJECTED);
  });

  it('should still resolve sh:node references to a shape without targets given as a provided shape', async () => {
    const [required, requiredAddress, provided, providedAddress] = await shapesOf(`
      ex:R a sh:NodeShape ; sh:targetClass ex:Place ; sh:property [ sh:path ex:address ; sh:node ex:RA ; sh:minCount 1 ] .
      ex:RA a sh:NodeShape ; sh:property [ sh:path ex:city ; sh:minCount 1 ] .
      ex:P a sh:NodeShape ; sh:targetClass ex:Place ; sh:property [ sh:path ex:address ; sh:node ex:PA ; sh:minCount 1 ] .
      ex:PA a sh:NodeShape ; sh:property [ sh:path ex:city ; sh:minCount 1 ] .`, 'R', 'RA', 'P', 'PA');
    expect(result([required, requiredAddress], [provided, providedAddress])).toBe(ContainmentResult.CONTAINED);
  });
});

describe('pairing shapes by their targets', () => {
  const NAME = 'sh:property [ sh:path ex:name ; sh:minCount 1 ]';

  it('should pair class targets that the hierarchy relates, in either direction', async () => {
    const [animal, dog] = await shapesOf(`
      ex:Animal a sh:NodeShape ; sh:targetClass ex:Animal ; ${NAME} .
      ex:Dog a sh:NodeShape ; sh:targetClass ex:Dog ; ${NAME} .`, 'Animal', 'Dog');
    const known = { hierarchy: hierarchy('ex:Dog rdfs:subClassOf ex:Mammal . ex:Mammal rdfs:subClassOf ex:Animal .') };
    expect(result([animal], [dog], known)).toBe(ContainmentResult.CONTAINED);
    expect(result([dog], [animal], known)).toBe(ContainmentResult.CONTAINED);
    expect(result([animal], [dog])).toBe(ContainmentResult.WEAKLY_REJECTED);
  });

  it('should pair subjects-of and objects-of targets by subproperty', async () => {
    const [knows, friend, knownBy, friendOf] = await shapesOf(`
      ex:Knows a sh:NodeShape ; sh:targetSubjectsOf ex:knows ; ${NAME} .
      ex:Friend a sh:NodeShape ; sh:targetSubjectsOf ex:friend ; ${NAME} .
      ex:KnownBy a sh:NodeShape ; sh:targetObjectsOf ex:knows ; ${NAME} .
      ex:FriendOf a sh:NodeShape ; sh:targetObjectsOf ex:friend ; ${NAME} .`, 'Knows', 'Friend', 'KnownBy', 'FriendOf');
    const known = { hierarchy: hierarchy('ex:friend rdfs:subPropertyOf ex:knows .') };
    expect(result([knows], [friend], known)).toBe(ContainmentResult.CONTAINED);
    expect(result([knownBy], [friendOf], known)).toBe(ContainmentResult.CONTAINED);
    // a subjects-of target does not pair with an objects-of target
    expect(result([knows], [friendOf], known)).toBe(ContainmentResult.WEAKLY_REJECTED);
  });

  it('should pair node targets on the same node', async () => {
    const [alice, alsoAlice, bob] = await shapesOf(`
      ex:A a sh:NodeShape ; sh:targetNode ex:alice ; ${NAME} .
      ex:B a sh:NodeShape ; sh:targetNode ex:alice, ex:carol ; ${NAME} .
      ex:C a sh:NodeShape ; sh:targetNode ex:bob ; ${NAME} .`, 'A', 'B', 'C');
    expect(result([alice], [alsoAlice])).toBe(ContainmentResult.CONTAINED);
    expect(result([alice], [bob])).toBe(ContainmentResult.WEAKLY_REJECTED);
  });

  it('should take the most favourable provided shape, and the least favourable required shape', async () => {
    const [name, age, open, closed] = await shapesOf(`
      ex:Name a sh:NodeShape ; sh:targetClass ex:Person ; ${NAME} .
      ex:Age a sh:NodeShape ; sh:targetClass ex:Person ; sh:property [ sh:path ex:age ; sh:minCount 1 ] .
      ex:Open a sh:NodeShape ; sh:targetClass ex:Person ; sh:property [ sh:path ex:name ] .
      ex:Closed a sh:NodeShape ; sh:targetClass ex:Person ; sh:closed true ; ${NAME} .`, 'Name', 'Age', 'Open', 'Closed');
    const report = solveShapeSubsumption({ requiredShapes: [name, age], providedShapes: [open, closed] });
    expect(report.requiredShapes.get('http://example.org/Name')).toMatchObject({
      result: ContainmentResult.CONTAINED,
      providedShape: 'http://example.org/Closed',
    });
    expect(report.requiredShapes.get('http://example.org/Age')).toMatchObject({
      result: ContainmentResult.WEAKLY_REJECTED,
      providedShape: 'http://example.org/Open',
    });
    expect(report.result).toBe(ContainmentResult.WEAKLY_REJECTED);
  });
});

describe('property constraints', () => {
  const pair = async (required: string, provided: string): Promise<ContainmentResult> => {
    const [r, p] = await shapesOf(`
      ex:R a sh:NodeShape ; sh:targetClass ex:T ; ${required} .
      ex:P a sh:NodeShape ; sh:targetClass ex:T ; ${provided} .`, 'R', 'P');
    return result([r], [p]);
  };

  it('should compare minimum and maximum counts', async () => {
    const required = 'sh:property [ sh:path ex:p ; sh:minCount 1 ; sh:maxCount 2 ]';
    expect(await pair(required, 'sh:property [ sh:path ex:p ; sh:minCount 2 ; sh:maxCount 2 ]')).toBe(ContainmentResult.CONTAINED);
    expect(await pair(required, 'sh:property [ sh:path ex:p ; sh:minCount 1 ; sh:maxCount 3 ]')).toBe(ContainmentResult.ALIGNED);
    expect(await pair(required, 'sh:property [ sh:path ex:p ; sh:minCount 1 ]')).toBe(ContainmentResult.ALIGNED);
    expect(await pair('sh:property [ sh:path ex:p ; sh:minCount 3 ]', 'sh:property [ sh:path ex:p ; sh:maxCount 2 ]'))
      .toBe(ContainmentResult.REJECTED);
  });

  it('should meet a constraint on a property that the provided shape forbids, unless it is required', async () => {
    expect(await pair('sh:property [ sh:path ex:p ; sh:datatype xsd:string ; sh:maxCount 1 ]', 'sh:property [ sh:path ex:p ; sh:maxCount 0 ]'))
      .toBe(ContainmentResult.CONTAINED);
    expect(await pair('sh:property [ sh:path ex:p ; sh:minCount 1 ]', 'sh:property [ sh:path ex:p ; sh:maxCount 0 ]'))
      .toBe(ContainmentResult.REJECTED);
  });

  it('should compare datatypes, and exclude another datatype', async () => {
    const required = 'sh:property [ sh:path ex:p ; sh:datatype xsd:string ; sh:minCount 1 ]';
    expect(await pair(required, 'sh:property [ sh:path ex:p ; sh:datatype xsd:string ; sh:minCount 1 ]')).toBe(ContainmentResult.CONTAINED);
    expect(await pair(required, 'sh:property [ sh:path ex:p ; sh:minCount 1 ]')).toBe(ContainmentResult.ALIGNED);
    expect(await pair(required, 'sh:property [ sh:path ex:p ; sh:datatype xsd:integer ; sh:minCount 1 ]')).toBe(ContainmentResult.REJECTED);
    expect(await pair(`${required}, [ sh:path ex:q ; sh:minCount 1 ]`, 'sh:property [ sh:path ex:p ; sh:datatype xsd:integer ], [ sh:path ex:q ; sh:minCount 1 ]'))
      .toBe(ContainmentResult.UNALINGED);
  });

  it('should compare numeric bounds in the same direction, and exclude bounds without common value', async () => {
    const required = 'sh:property [ sh:path ex:age ; sh:datatype xsd:integer ; sh:minInclusive 0 ; sh:minCount 1 ]';
    const provided = (bounds: string): string => `sh:property [ sh:path ex:age ; sh:datatype xsd:integer ; ${bounds} ; sh:minCount 1 ]`;
    expect(await pair(required, provided('sh:minExclusive 5'))).toBe(ContainmentResult.CONTAINED);
    expect(await pair(required, provided('sh:minInclusive 0 ; sh:maxInclusive 120'))).toBe(ContainmentResult.CONTAINED);
    expect(await pair(required, provided('sh:minInclusive -5'))).toBe(ContainmentResult.ALIGNED);
    expect(await pair(required, provided('sh:maxExclusive 0'))).toBe(ContainmentResult.REJECTED);
    expect(await pair(required, provided('sh:maxInclusive 0'))).toBe(ContainmentResult.ALIGNED);
  });

  it('should only meet a pattern with the same pattern and flags', async () => {
    const required = 'sh:property [ sh:path ex:zip ; sh:datatype xsd:string ; sh:pattern "^[0-9]{4}$" ; sh:minCount 1 ]';
    expect(await pair(required, 'sh:property [ sh:path ex:zip ; sh:datatype xsd:string ; sh:pattern "^[0-9]{4}$" ; sh:minCount 1 ]'))
      .toBe(ContainmentResult.CONTAINED);
    expect(await pair(required, 'sh:property [ sh:path ex:zip ; sh:datatype xsd:string ; sh:pattern "^[0-9]{4}$" ; sh:flags "i" ; sh:minCount 1 ]'))
      .toBe(ContainmentResult.ALIGNED);
  });

  it('should meet a class constraint with a subclass that the hierarchy relates', async () => {
    const [r, p] = await shapesOf(`
      ex:R a sh:NodeShape ; sh:targetClass ex:T ; sh:property [ sh:path ex:pet ; sh:class ex:Animal ; sh:minCount 1 ] .
      ex:P a sh:NodeShape ; sh:targetClass ex:T ; sh:property [ sh:path ex:pet ; sh:class ex:Dog ; sh:minCount 1 ] .`, 'R', 'P');
    expect(result([r], [p], { hierarchy: hierarchy('ex:Dog rdfs:subClassOf ex:Animal .') })).toBe(ContainmentResult.CONTAINED);
    expect(result([r], [p])).toBe(ContainmentResult.ALIGNED);
    expect(result([p], [r], { hierarchy: hierarchy('ex:Dog rdfs:subClassOf ex:Animal .') })).toBe(ContainmentResult.ALIGNED);
  });
});

describe('negative property constraints and closed shapes', () => {
  const pair = async (required: string, provided: string): Promise<ContainmentResult> => {
    const [r, p] = await shapesOf(`
      ex:R a sh:NodeShape ; sh:targetClass ex:T ; ${required} .
      ex:P a sh:NodeShape ; sh:targetClass ex:T ; ${provided} .`, 'R', 'P');
    return result([r], [p]);
  };

  it('should meet a negative property constraint when the provided shape admits no value', async () => {
    const required = 'sh:property [ sh:path ex:name ] ; sh:not [ sh:path ex:pw ; sh:minCount 1 ]';
    expect(await pair(required, 'sh:property [ sh:path ex:name ] ; sh:not [ sh:path ex:pw ; sh:minCount 1 ]')).toBe(ContainmentResult.CONTAINED);
    expect(await pair(required, 'sh:closed true ; sh:property [ sh:path ex:name ]')).toBe(ContainmentResult.CONTAINED);
    expect(await pair(required, 'sh:property [ sh:path ex:name ]')).toBe(ContainmentResult.ALIGNED);
    // requiring what the required shape forbids is a contradiction
    expect(await pair(required, 'sh:property [ sh:path ex:name ], [ sh:path ex:pw ; sh:minCount 1 ]')).toBe(ContainmentResult.REJECTED);
  });

  it('should meet closedness with a closed shape that declares no other property', async () => {
    const required = 'sh:closed true ; sh:property [ sh:path ex:name ], [ sh:path ex:age ]';
    expect(await pair(required, 'sh:closed true ; sh:property [ sh:path ex:name ]')).toBe(ContainmentResult.CONTAINED);
    expect(await pair(required, 'sh:closed true ; sh:property [ sh:path ex:name ], [ sh:path ex:pw ]')).toBe(ContainmentResult.ALIGNED);
    expect(await pair(required, 'sh:property [ sh:path ex:name ]')).toBe(ContainmentResult.ALIGNED);
    expect(await pair(required, 'sh:property [ sh:path ex:name ], [ sh:path ex:pw ; sh:minCount 1 ]')).toBe(ContainmentResult.UNALINGED);
  });

  it('should count the ignored properties of a closed shape as declared', async () => {
    const required = 'sh:closed true ; sh:ignoredProperties ( rdf:type ) ; sh:property [ sh:path ex:name ]';
    expect(await pair(required, 'sh:closed true ; sh:property [ sh:path ex:name ], [ sh:path rdf:type ]')).toBe(ContainmentResult.CONTAINED);
  });
});

describe('disjunctions', () => {
  const pair = async (required: string, provided: string): Promise<ContainmentResult> => {
    const [r, p] = await shapesOf(`
      ex:R a sh:NodeShape ; sh:targetClass ex:T ; ${required} .
      ex:P a sh:NodeShape ; sh:targetClass ex:T ; ${provided} .`, 'R', 'P');
    return result([r], [p]);
  };
  const EMAIL_OR_PHONE = 'sh:or ( [ sh:path ex:email ; sh:minCount 1 ] [ sh:path ex:phone ; sh:minCount 1 ] )';

  it('should meet a disjunction of the required shape through one of its branches', async () => {
    expect(await pair(EMAIL_OR_PHONE, 'sh:property [ sh:path ex:phone ; sh:minCount 1 ]')).toBe(ContainmentResult.CONTAINED);
    expect(await pair(EMAIL_OR_PHONE, 'sh:property [ sh:path ex:phone ]')).toBe(ContainmentResult.ALIGNED);
    expect(await pair(EMAIL_OR_PHONE, 'sh:closed true ; sh:property [ sh:path ex:name ; sh:minCount 1 ]')).toBe(ContainmentResult.REJECTED);
  });

  it('should meet a constraint that each branch of a disjunction of the provided shape meets', async () => {
    expect(await pair('sh:property [ sh:path ex:contact ; sh:minCount 1 ]', `sh:or (
      [ sh:path ex:contact ; sh:minCount 1 ; sh:datatype xsd:string ]
      [ sh:path ex:contact ; sh:minCount 2 ] )`)).toBe(ContainmentResult.CONTAINED);
    expect(await pair(EMAIL_OR_PHONE, `sh:or ( [ sh:path ex:email ; sh:minCount 1 ] [ sh:path ex:phone ; sh:minCount 1 ] )`))
      .toBe(ContainmentResult.CONTAINED);
    expect(await pair(EMAIL_OR_PHONE, `sh:or ( [ sh:path ex:email ; sh:minCount 1 ] [ sh:path ex:fax ; sh:minCount 1 ] )`))
      .toBe(ContainmentResult.ALIGNED);
  });
});

describe('sh:node references', () => {
  it('should compare the shapes that both sides reach, ignoring their targets', async () => {
    const [r, p] = await shapesOf(`
      ex:R a sh:NodeShape ; sh:targetClass ex:Place ; sh:property [ sh:path ex:address ; sh:node ex:RA ; sh:minCount 1 ] .
      ex:RA a sh:NodeShape ; sh:targetClass ex:Address ; sh:property [ sh:path ex:city ; sh:minCount 1 ] .
      ex:P a sh:NodeShape ; sh:targetClass ex:Place ; sh:property [ sh:path ex:address ; sh:node ex:PA ; sh:minCount 1 ] .
      ex:PA a sh:NodeShape ; sh:targetClass ex:Building ; sh:property [ sh:path ex:city ; sh:minCount 1 ] .`, 'R', 'P');
    const [ra, pa] = await shapesOf(`
      ex:RA a sh:NodeShape ; sh:targetClass ex:Address ; sh:property [ sh:path ex:city ; sh:minCount 1 ] .
      ex:PA a sh:NodeShape ; sh:targetClass ex:Building ; sh:property [ sh:path ex:city ; sh:minCount 1 ] .`, 'RA', 'PA');
    expect(result([r], [p], { requiredLinkedShapes: [ra], providedLinkedShapes: [pa] })).toBe(ContainmentResult.CONTAINED);
  });

  it('should terminate on cyclic references, and contain a cycle that every step meets', async () => {
    const [r, p] = await shapesOf(`
      ex:R a sh:NodeShape ; sh:targetClass ex:Person ; sh:property [ sh:path ex:knows ; sh:node ex:R ] , [ sh:path ex:name ; sh:minCount 1 ] .
      ex:P a sh:NodeShape ; sh:targetClass ex:Person ; sh:property [ sh:path ex:knows ; sh:node ex:P ] , [ sh:path ex:name ; sh:minCount 1 ] .`, 'R', 'P');
    expect(result([r], [p])).toBe(ContainmentResult.CONTAINED);
  });

  it('should refute a cycle that a step does not meet', async () => {
    const [r, p, q] = await shapesOf(`
      ex:R a sh:NodeShape ; sh:targetClass ex:Person ; sh:property [ sh:path ex:knows ; sh:node ex:R ] , [ sh:path ex:name ; sh:minCount 1 ] .
      ex:P a sh:NodeShape ; sh:targetClass ex:Person ; sh:property [ sh:path ex:knows ; sh:node ex:Q ] , [ sh:path ex:name ; sh:minCount 1 ] .
      ex:Q a sh:NodeShape ; sh:property [ sh:path ex:knows ; sh:node ex:P ] .`, 'R', 'P', 'Q');
    const report = solveShapeSubsumption({ requiredShapes: [r], providedShapes: [p], providedLinkedShapes: [q] });
    expect(report.result).toBe(ContainmentResult.ALIGNED);
    expect(report.requiredShapes.get('http://example.org/R')!.constraints).toContainEqual(
      { kind: 'property', predicate: 'http://example.org/knows', outcome: 'possible' });
  });
});

describe('constraints outside the profile', () => {
  it('should never contain a required shape with one, and report it', async () => {
    const [r, p] = await shapesOf(`
      ex:R a sh:NodeShape ; sh:targetClass ex:T ; sh:property [ sh:path ex:code ; sh:minCount 1 ; sh:minLength 3 ] .
      ex:P a sh:NodeShape ; sh:targetClass ex:T ; sh:property [ sh:path ex:code ; sh:minCount 1 ] .`, 'R', 'P');
    const report = solveShapeSubsumption({ requiredShapes: [r], providedShapes: [p] });
    expect(report.result).toBe(ContainmentResult.ALIGNED);
    expect(report.unsupported).toStrictEqual(['CONSTRAINT']);
  });

  it('should ignore one of a provided shape', async () => {
    const [r, p] = await shapesOf(`
      ex:R a sh:NodeShape ; sh:targetClass ex:T ; sh:property [ sh:path ex:code ; sh:minCount 1 ] .
      ex:P a sh:NodeShape ; sh:targetClass ex:T ; sh:property [ sh:path ex:code ; sh:minCount 1 ; sh:in ( "a" "b" ) ] .`, 'R', 'P');
    const report = solveShapeSubsumption({ requiredShapes: [r], providedShapes: [p] });
    expect(report.result).toBe(ContainmentResult.CONTAINED);
    expect(report.unsupported).toBeUndefined();
  });

  it('should report one of a shape that a required shape reaches through sh:node', async () => {
    const [r, ra, p] = await shapesOf(`
      ex:R a sh:NodeShape ; sh:targetClass ex:T ; sh:property [ sh:path ex:a ; sh:node ex:RA ; sh:minCount 1 ] .
      ex:RA a sh:NodeShape ; sh:property [ sh:path ex:b ; sh:hasValue ex:c ] .
      ex:P a sh:NodeShape ; sh:targetClass ex:T ; sh:property [ sh:path ex:a ; sh:node ex:RA ; sh:minCount 1 ] .`, 'R', 'RA', 'P');
    const report = solveShapeSubsumption({ requiredShapes: [r], requiredLinkedShapes: [ra], providedShapes: [p], providedLinkedShapes: [ra] });
    expect(report.result).toBe(ContainmentResult.ALIGNED);
    expect(report.unsupported).toStrictEqual(['CONSTRAINT']);
  });
});
