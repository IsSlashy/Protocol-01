// Ported from the front end Spizz made for Styx (styx-fe, commit 1369253, src/scene/layout.test.ts).
// Only the import paths changed.
import { describe, expect, it } from 'vitest'
import { BOAT_WIDTH_IN_FRAME, boatScreenBox, ntscResolution, pointBudget, sceneLayout } from '@/app/_styx/scene/layout'
import { projectToNdc } from '@/app/_styx/scene/math'

const LANDSCAPE = 16 / 9
const PORTRAIT = 375 / 812
/** NDC y (+1 top, −1 bottom) → fraction of viewport height from the top. */
const fromTop = (ndcY: number) => (1 - ndcY) / 2

describe('sceneLayout', () => {
  it('puts the horizon 62% down the viewport', () => {
    const { viewProj, eye } = sceneLayout(LANDSCAPE)
    const [, y] = projectToNdc(viewProj, [0, eye[1], -1e4])
    expect(fromTop(y)).toBeCloseTo(0.62, 3)
  })

  it('puts mean water level at the boat 76% down the viewport', () => {
    const { viewProj, boat } = sceneLayout(LANDSCAPE)
    const [, y] = projectToNdc(viewProj, [0, 0, boat.z])
    expect(fromTop(y)).toBeCloseTo(0.76, 3)
  })

  it('makes the boat frame about 70% of viewport height on landscape screens', () => {
    const { viewProj, boat } = sceneLayout(LANDSCAPE)
    const [, top] = projectToNdc(viewProj, [0, boat.bottomY + boat.size, boat.z])
    const [, bottom] = projectToNdc(viewProj, [0, boat.bottomY, boat.z])
    expect((top - bottom) / 2).toBeCloseTo(0.7, 1)
  })

  it('caps the visible boat at 85% of viewport width on portrait phones', () => {
    const { viewProj, boat } = sceneLayout(PORTRAIT)
    const halfWidth = (BOAT_WIDTH_IN_FRAME * boat.size) / 2
    const [left] = projectToNdc(viewProj, [-halfWidth, 0, boat.z])
    const [right] = projectToNdc(viewProj, [halfWidth, 0, boat.z])
    expect((right - left) / 2).toBeCloseTo(0.85, 3)
  })

  it('reports where the top edge of the screen is at any distance ahead', () => {
    const { viewProj, eye, topEdgeSlope } = sceneLayout(LANDSCAPE)
    for (const distance of [5, 20, 60]) {
      const [, y] = projectToNdc(viewProj, [0, eye[1] + distance * topEdgeSlope, -distance])
      expect(y).toBeCloseTo(1, 3)
    }
  })

  it('stands the boat so its measured waterline sits at mean water level', () => {
    const { boat } = sceneLayout(LANDSCAPE)
    expect(boat.bottomY + (1 - 0.68) * boat.size).toBeCloseTo(0, 6)
  })
})

describe('boatScreenBox', () => {
  it('places the boat centred, from below the horizon to under the waterline, on a 16:9 screen', () => {
    const box = boatScreenBox(LANDSCAPE)
    expect(box.x + box.width / 2).toBeCloseTo(0.5, 1) // the visible boat sits a touch right of its frame's centre
    expect(box.y).toBeGreaterThan(0.38)
    expect(box.y).toBeLessThan(0.46)
    expect(box.y + box.height).toBeGreaterThan(0.76)
    expect(box.y + box.height).toBeLessThan(0.82)
    expect(box.width).toBeGreaterThan(0.25)
    expect(box.width).toBeLessThan(0.35)
  })

  it('fills more of the width on a portrait phone', () => {
    expect(boatScreenBox(PORTRAIT).width).toBeGreaterThan(0.7)
  })
})

describe('ntscResolution', () => {
  it('films laptops and desktops at NTSC’s 480 lines', () => {
    expect(ntscResolution(1440, 900)).toEqual({ width: 768, height: 480 })
    expect(ntscResolution(2560, 1440)).toEqual({ width: 853, height: 480 })
  })

  it('films phones at 360 lines across their short side', () => {
    expect(ntscResolution(375, 812)).toEqual({ width: 360, height: 780 })
    expect(ntscResolution(812, 375)).toEqual({ width: 780, height: 360 })
  })

  it('films nothing while the page has no size yet (e.g. loaded in a background tab)', () => {
    expect(ntscResolution(0, 0)).toEqual({ width: 0, height: 0 })
    expect(ntscResolution(1024, 0)).toEqual({ width: 0, height: 0 })
  })
})

describe('pointBudget', () => {
  it('gives a 375×812 phone about 12k points', () => {
    expect(pointBudget(375, 812)).toBe(12_000)
  })

  it('gives a 1440×900 laptop about 35k points', () => {
    expect(pointBudget(1440, 900)).toBe(35_000)
  })

  it('clamps huge and tiny viewports', () => {
    expect(pointBudget(3840, 2160)).toBe(60_000)
    expect(pointBudget(200, 200)).toBe(8_000)
  })
})
