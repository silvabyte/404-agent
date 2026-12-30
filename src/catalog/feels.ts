/** Where a style's beats usually sit, by the tags in tags.ts: a tempo and what the parts do. A starting point, not a rule. */
export interface Feel { bpm: [number, number]; feel: string }

export const FEELS: Record<string, Feel> = {
  "new wave": { bpm: [110, 150], feel: "straight 8ths, kick on 1 and 3 or four to the floor, a big snare or clap on 2 and 4, a driving synth bass in 8ths or octaves, a simple lead or pad on top" },
  "post-punk": { bpm: [115, 160], feel: "stiff, dry machine drums, toms as part of the beat, a melodic bass high up the neck, thin cold synths" },
  "italo disco": { bpm: [110, 130], feel: "four to the floor, open hat on the offbeat, octave bass in 8ths or 16ths, claps on 2 and 4, a bright lead melody" },
  "electro": { bpm: [110, 135], feel: "syncopated 808 kick, snare on 2 and 4, 16th hats, cowbell or claves, a robotic bassline" },
  "80s": { bpm: [85, 130], feel: "big gated snare on 2 and 4, simple solid kick, 8th hats, synth bass in 8ths, wide pads" },
  "boom bap": { bpm: [84, 96], feel: "swung 16ths, kick on 1 and around the and of 3, hard snare on 2 and 4, loose 8th hats, short bass notes that answer the kick" },
  "lofi": { bpm: [70, 90], feel: "soft, late and swung drums, quiet hats, dusty snare or brush on 2 and 4, jazzy keys, round bass" },
  "trap": { bpm: [130, 160], feel: "half time: snare or clap on 3, fast hats with rolls, long 808 bass following the kick, sparse bells" },
  "hip hop": { bpm: [80, 100], feel: "snare on 2 and 4, syncopated kick, 8th or 16th hats, bass with the kick" },
  "house": { bpm: [118, 128], feel: "four to the floor, clap or snare on 2 and 4, open hat on every offbeat, a syncopated bass, offbeat chord stabs" },
  "techno": { bpm: [125, 145], feel: "four to the floor, offbeat open hat, 16th closed hats or ride, one or two bass notes, slow changes" },
  "industrial": { bpm: [100, 140], feel: "hard distorted kick, metal hits, a pounding 16th bass on one note" },
  "disco": { bpm: [105, 125], feel: "four to the floor, open hat on the offbeats, 16th hats, claps, octave bass, congas" },
  "ambient": { bpm: [60, 95], feel: "few drums and long tails: pads, bells and mallets, lots of space" },
  "reggae": { bpm: [65, 95], feel: "kick and rim on 3 (one drop), rim clicks, deep round bass, offbeat chords" },
  "latin": { bpm: [90, 130], feel: "congas, bongos, claves, cowbell and shakers around the 3-2 clave, bass on the and of 2 and on 4" },
  "drum and bass": { bpm: [160, 176], feel: "kick on 1 and the and of 3, snare on 2 and 4, 8th hats with ghost snares, a long sub bass" },
  "r&b": { bpm: [65, 100], feel: "808 kick, snaps or rim on 2 and 4, swung 16th hats, warm keys and sub bass" },
  "synthpop": { bpm: [110, 150], feel: "straight 8ths, kick on 1 and 3 or four to the floor, a big snare or clap on 2 and 4, a driving synth bass in 8ths or octaves, a simple lead or pad on top" },
  "synthwave": { bpm: [85, 130], feel: "big gated snare on 2 and 4, simple solid kick, 8th hats, synth bass in 8ths, wide pads" },
  "funk": { bpm: [105, 125], feel: "four to the floor, open hat on the offbeats, 16th hats, claps, octave bass, congas" },
};
