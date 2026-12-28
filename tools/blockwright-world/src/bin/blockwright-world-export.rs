use bedrock_world::{
    BedrockWorld, BedrockWorldError, ChunkPos, ChunkRecordTag, Dimension, McStructureFile,
    McStructureSize, NbtTag, OpenOptions, ParsedChunkRecordValue, SubChunkFormat,
};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::BTreeMap,
    env,
    io::{self, Write},
    path::PathBuf,
    process,
};

#[derive(Deserialize)]
struct Region {
    min: [i32; 3],
    max: [i32; 3],
}

impl Region {
    fn read(
        &self,
        world: &BedrockWorld,
        dimension: Dimension,
    ) -> bedrock_world::Result<McStructureFile> {
        let edge = |axis: usize| {
            self.max[axis]
                .checked_sub(self.min[axis])
                .filter(|n| (1..=512).contains(n))
                .ok_or_else(|| {
                    BedrockWorldError::Validation("readback tile edge must be 1–512".into())
                })
        };
        let size = McStructureSize {
            x: edge(0)?,
            y: edge(1)?,
            z: edge(2)?,
        };
        if i64::from(size.x) * i64::from(size.y) * i64::from(size.z) > 2_000_000 {
            return Err(BedrockWorldError::Validation(
                "readback tile exceeds two million cells".into(),
            ));
        }
        let [x, y, z] = self.min;
        McStructureFile::from_world_region_blocking(world, dimension, x, y, z, size)
    }
}

fn requested_regions() -> bedrock_world::Result<Vec<Region>> {
    serde_json::from_reader(io::stdin().lock())
        .map_err(|error| BedrockWorldError::Validation(format!("invalid regions: {error}")))
}

/// Write one bounded frame: payload length, palette JSON length, palette,
/// then little-endian u16 indices in x/y/z order (palette entry 0 is air).
fn write_blocks(out: &mut impl Write, region: McStructureFile) -> bedrock_world::Result<()> {
    let mut palette = Vec::with_capacity(region.palette.len());
    for block in region.palette {
        let states = block
            .states
            .into_iter()
            .map(|(name, value)| {
                let value = match value {
                    NbtTag::Byte(value) => json!(value),
                    NbtTag::Short(value) => json!(value),
                    NbtTag::Int(value) => json!(value),
                    NbtTag::String(value) => json!(value),
                    _ => {
                        return Err(BedrockWorldError::Validation(format!(
                            "unsupported state {name} on {}",
                            block.name
                        )));
                    }
                };
                Ok((name, value))
            })
            .collect::<bedrock_world::Result<serde_json::Map<_, _>>>()?;
        palette.push(json!({ "name": block.name, "states": states }));
    }
    let palette = serde_json::to_vec(&palette).map_err(|error| {
        BedrockWorldError::Validation(format!("cannot encode block palette: {error}"))
    })?;
    let mut indices = Vec::with_capacity(region.primary_indices.len() * 2);
    for id in region.primary_indices {
        let index = if id == -1 {
            0
        } else {
            u16::try_from(id).map_err(|_| {
                BedrockWorldError::Validation("readback palette index exceeds u16".into())
            })?
        };
        indices.extend_from_slice(&index.to_le_bytes());
    }
    let length = 4 + palette.len() + indices.len();
    if length > 8 * 1024 * 1024 {
        return Err(BedrockWorldError::Validation(
            "readback frame exceeds 8 MiB".into(),
        ));
    }
    out.write_all(&(length as u32).to_le_bytes())?;
    out.write_all(&(palette.len() as u32).to_le_bytes())?;
    out.write_all(&palette)?;
    out.write_all(&indices)?;
    Ok(())
}

fn in_region_i64(position: [i32; 3], min: [i64; 3], max: [i64; 3]) -> bool {
    (0..3).all(|axis| {
        let value = i64::from(position[axis]);
        value >= min[axis] && value < max[axis]
    })
}

fn in_region_f64(position: [f64; 3], min: [i64; 3], max: [i64; 3]) -> bool {
    (0..3).all(|axis| {
        let value = position[axis];
        value >= min[axis] as f64 && value < max[axis] as f64
    })
}

/// Read-only metadata inspection for one bounded region. Reuses the same
/// `bedrock-world` chunk parsing as structure export, and adds markers for data
/// that a primary-layer structure export would drop or cannot decode.
fn inspect_region(
    world: &BedrockWorld,
    dimension: Dimension,
    min: [i32; 3],
    size: [i32; 3],
) -> bedrock_world::Result<serde_json::Value> {
    if size.iter().any(|&edge| edge <= 0) {
        return Err(BedrockWorldError::Validation(
            "inspection size must be positive".into(),
        ));
    }
    let volume = i64::from(size[0]) * i64::from(size[1]) * i64::from(size[2]);
    if volume > 2_000_000 {
        return Err(BedrockWorldError::Validation(
            "inspection region exceeds two million cells".into(),
        ));
    }
    let min64 = [i64::from(min[0]), i64::from(min[1]), i64::from(min[2])];
    let max64 = [
        min64[0]
            .checked_add(i64::from(size[0]))
            .ok_or_else(|| BedrockWorldError::Validation("inspection max x overflowed".into()))?,
        min64[1]
            .checked_add(i64::from(size[1]))
            .ok_or_else(|| BedrockWorldError::Validation("inspection max y overflowed".into()))?,
        min64[2]
            .checked_add(i64::from(size[2]))
            .ok_or_else(|| BedrockWorldError::Validation("inspection max z overflowed".into()))?,
    ];
    let max = [
        i32::try_from(max64[0])
            .map_err(|_| BedrockWorldError::Validation("inspection max x overflowed".into()))?,
        i32::try_from(max64[1])
            .map_err(|_| BedrockWorldError::Validation("inspection max y overflowed".into()))?,
        i32::try_from(max64[2])
            .map_err(|_| BedrockWorldError::Validation("inspection max z overflowed".into()))?,
    ];
    let min_cx = min64[0].div_euclid(16);
    let max_cx = (max64[0] - 1).div_euclid(16);
    let min_cz = min64[2].div_euclid(16);
    let max_cz = (max64[2] - 1).div_euclid(16);

    let mut chunks = Vec::new();
    let mut record_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut entities = Vec::new();
    let mut block_entities = Vec::new();
    let mut pending_ticks = Vec::new();
    let mut hardcoded_spawn_areas = Vec::new();
    let mut secondary_layers = Vec::new();
    let mut unsupported = Vec::new();

    for cx in min_cx..=max_cx {
        for cz in min_cz..=max_cz {
            let pos = ChunkPos {
                x: i32::try_from(cx)
                    .map_err(|_| BedrockWorldError::Validation("chunk x out of range".into()))?,
                z: i32::try_from(cz)
                    .map_err(|_| BedrockWorldError::Validation("chunk z out of range".into()))?,
                dimension,
            };
            let parsed = world.parse_chunk_blocking(pos)?;
            let present = !parsed.records.is_empty();
            let mut chunk_counts: BTreeMap<String, usize> = BTreeMap::new();
            for record in &parsed.records {
                let tag = format!("{:?}", record.key.tag);
                *chunk_counts.entry(tag.clone()).or_default() += 1;
                *record_counts.entry(tag.clone()).or_default() += 1;
                match &record.value {
                    ParsedChunkRecordValue::SubChunk(subchunk) => match &subchunk.format {
                        SubChunkFormat::Paletted { storages, .. } => {
                            let y_base = i64::from(subchunk.y) * 16;
                            let y_start = y_base.max(min64[1]);
                            let y_end = (y_base + 16).min(max64[1]);
                            if y_start >= y_end {
                                continue;
                            }
                            let x_start = (cx * 16).max(min64[0]);
                            let x_end = (cx * 16 + 16).min(max64[0]);
                            let z_start = (cz * 16).max(min64[2]);
                            let z_end = (cz * 16 + 16).min(max64[2]);
                            for (layer, storage) in storages.iter().enumerate().skip(1) {
                                if !storage
                                    .states
                                    .iter()
                                    .any(|state| state.name != "minecraft:air")
                                {
                                    continue;
                                }
                                let mut count = 0usize;
                                let mut positions = Vec::new();
                                let mut truncated = false;
                                for x in x_start..x_end {
                                    for y in y_start..y_end {
                                        for z in z_start..z_end {
                                            let lx = x.rem_euclid(16) as u8;
                                            let ly = y.rem_euclid(16) as u8;
                                            let lz = z.rem_euclid(16) as u8;
                                            let Some(state) = storage.block_state_at(lx, ly, lz)
                                            else {
                                                continue;
                                            };
                                            if state.name == "minecraft:air" {
                                                continue;
                                            }
                                            count += 1;
                                            if positions.len() < 128 {
                                                positions.push(json!([x, y, z]));
                                            } else {
                                                truncated = true;
                                            }
                                        }
                                    }
                                }
                                if count > 0 {
                                    secondary_layers.push(json!({
                                        "chunk": [cx, cz],
                                        "subchunkY": subchunk.y,
                                        "layer": layer,
                                        "count": count,
                                        "positions": positions,
                                        "truncated": truncated,
                                    }));
                                }
                            }
                        }
                        other => {
                            let format = match other {
                                SubChunkFormat::LegacySubChunk(_) => "legacy-subchunk",
                                SubChunkFormat::LegacyTerrain => "legacy-terrain-format",
                                SubChunkFormat::FixedArrayV1 => "fixed-array-v1",
                                SubChunkFormat::Raw { .. } => "raw",
                                SubChunkFormat::Paletted { .. } => unreachable!(),
                            };
                            unsupported.push(json!({
                                "kind": "unsupported-subchunk-format",
                                "chunk": [cx, cz],
                                "subchunkY": subchunk.y,
                                "format": format,
                            }));
                        }
                    },
                    ParsedChunkRecordValue::LegacyTerrain(_) => {
                        unsupported.push(json!({
                            "kind": "legacy-terrain",
                            "chunk": [cx, cz],
                        }));
                    }
                    ParsedChunkRecordValue::Entities(list) => {
                        for entity in list {
                            match entity.position {
                                Some(position) if in_region_f64(position, min64, max64) => {
                                    entities.push(json!({
                                        "identifier": entity.identifier,
                                        "position": position,
                                        "uniqueId": entity.unique_id,
                                    }));
                                }
                                Some(_) => {}
                                None => unsupported.push(json!({
                                    "kind": "entity-without-position",
                                    "chunk": [cx, cz],
                                    "identifier": entity.identifier,
                                })),
                            }
                        }
                    }
                    ParsedChunkRecordValue::BlockEntities(list) => {
                        for entity in list {
                            match entity.position {
                                Some(position) if in_region_i64(position, min64, max64) => {
                                    block_entities.push(json!({
                                        "id": entity.id,
                                        "position": position,
                                        "customName": entity.custom_name,
                                    }));
                                }
                                Some(_) => {}
                                None => unsupported.push(json!({
                                    "kind": "block-entity-without-position",
                                    "chunk": [cx, cz],
                                    "id": entity.id,
                                })),
                            }
                        }
                    }
                    ParsedChunkRecordValue::PendingTicks(ticks) if !ticks.is_empty() => {
                        pending_ticks.push(json!({
                            "chunk": [cx, cz],
                            "count": ticks.len(),
                        }));
                    }
                    ParsedChunkRecordValue::HardcodedSpawnAreas(areas) if !areas.is_empty() => {
                        hardcoded_spawn_areas.push(json!({
                            "chunk": [cx, cz],
                            "count": areas.len(),
                        }));
                    }
                    ParsedChunkRecordValue::Raw(value) => {
                        let routine = matches!(
                            record.key.tag,
                            ChunkRecordTag::Version
                                | ChunkRecordTag::VersionOld
                                | ChunkRecordTag::LegacyVersion
                                | ChunkRecordTag::FinalizedState
                                | ChunkRecordTag::Data3D
                                | ChunkRecordTag::Data2D
                                | ChunkRecordTag::Data2DLegacy
                                | ChunkRecordTag::BiomeState
                                | ChunkRecordTag::ConversionData
                                | ChunkRecordTag::Checksums
                                | ChunkRecordTag::GenerationSeed
                                | ChunkRecordTag::MetaDataHash
                                | ChunkRecordTag::ActorDigestVersion
                                | ChunkRecordTag::GeneratedPreCavesAndCliffsBlending
                                | ChunkRecordTag::BlendingBiomeHeight
                                | ChunkRecordTag::BlendingData
                        );
                        if !routine {
                            unsupported.push(json!({
                                "kind": "unparsed-record",
                                "chunk": [cx, cz],
                                "tag": tag,
                                "bytes": value.len(),
                            }));
                        }
                    }
                    _ => {}
                }
            }
            chunks.push(json!({
                "x": cx,
                "z": cz,
                "present": present,
                "records": chunk_counts,
            }));
        }
    }

    Ok(json!({
        "ok": true,
        "dimension": dimension.id(),
        "min": min,
        "max": max,
        "size": size,
        "chunks": chunks,
        "recordCounts": record_counts,
        "entities": entities,
        "blockEntities": block_entities,
        "pendingTicks": pending_ticks,
        "hardcodedSpawnAreas": hardcoded_spawn_areas,
        "secondaryLayers": secondary_layers,
        "unsupported": unsupported,
    }))
}

fn value(args: &[String], flag: &str) -> String {
    let index = args
        .iter()
        .position(|arg| arg == flag)
        .unwrap_or_else(|| usage());
    args.get(index + 1).cloned().unwrap_or_else(|| usage())
}
fn number(args: &[String], flag: &str) -> i32 {
    value(args, flag).parse().unwrap_or_else(|_| usage())
}
fn usage() -> ! {
    eprintln!(
        "usage: blockwright-world-export --world PATH --output FILE --x N --y N --z N --size-x N --size-y N --size-z N [--dimension N]\n       blockwright-world-export --world PATH --output DIRECTORY --regions-stdin [--dimension N]\n       blockwright-world-export --world PATH --blocks-stdin [--dimension N]\n       blockwright-world-export --world PATH --inspect --x N --y N --z N --size-x N --size-y N --size-z N [--dimension N]"
    );
    process::exit(2);
}
fn main() {
    let args: Vec<_> = env::args().skip(1).collect();
    let world_path = PathBuf::from(value(&args, "--world"));
    let dimension_id = if args.iter().any(|arg| arg == "--dimension") {
        number(&args, "--dimension")
    } else {
        0
    };
    let result = (|| -> bedrock_world::Result<()> {
        let dimension = match dimension_id {
            0 => Dimension::Overworld,
            1 => Dimension::Nether,
            2 => Dimension::End,
            id => {
                return Err(BedrockWorldError::Validation(format!(
                    "unsupported dimension {id}; expected 0 (Overworld), 1 (Nether), or 2 (End)"
                )));
            }
        };
        let world = BedrockWorld::open_blocking(&world_path, OpenOptions::default())?;
        if args.iter().any(|arg| arg == "--blocks-stdin") {
            let mut out = io::BufWriter::new(io::stdout().lock());
            for region in requested_regions()? {
                write_blocks(&mut out, region.read(&world, dimension)?)?;
            }
            out.flush()?;
            return Ok(());
        }
        if args.iter().any(|arg| arg == "--inspect") {
            let min = [
                number(&args, "--x"),
                number(&args, "--y"),
                number(&args, "--z"),
            ];
            let size = [
                number(&args, "--size-x"),
                number(&args, "--size-y"),
                number(&args, "--size-z"),
            ];
            println!("{}", inspect_region(&world, dimension, min, size)?);
            return Ok(());
        }
        let output = PathBuf::from(value(&args, "--output"));
        if args.iter().any(|arg| arg == "--regions-stdin") {
            let regions = requested_regions()?;
            for (index, region) in regions.iter().enumerate() {
                region
                    .read(&world, dimension)?
                    .write_to_path(&output.join(format!("{index}.mcstructure")))?;
            }
            println!("{}", json!({"ok":true,"regions":regions.len()}));
            return Ok(());
        }
        let size = McStructureSize {
            x: number(&args, "--size-x"),
            y: number(&args, "--size-y"),
            z: number(&args, "--size-z"),
        };
        let structure = McStructureFile::from_world_region_blocking(
            &world,
            dimension,
            number(&args, "--x"),
            number(&args, "--y"),
            number(&args, "--z"),
            size,
        )?;
        structure.write_to_path(&output)?;
        println!(
            "{}",
            json!({"ok":true,"output":output,"size":[size.x,size.y,size.z]})
        );
        Ok(())
    })();
    if let Err(error) = result {
        eprintln!(
            "{}",
            json!({"ok":false,"error":error.to_string(),"kind":format!("{:?}",error.kind())})
        );
        process::exit(1);
    }
}
