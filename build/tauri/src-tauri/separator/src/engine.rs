//! Running the network: ONNX Runtime on the CPU, CoreML, WebGPU or MIGraphX.

use std::path::Path;

use ort::session::Session;
use ort::session::builder::GraphOptimizationLevel;
use ort::value::{Outlet, TensorElementType, TensorRef, ValueType};

use crate::spec::SPEC_LEN;
use crate::{BINS, FRAMES, SEGMENT, SOURCES};

/// One segment's result: `spec` is `[SOURCES][4][BINS][FRAMES]`, `wave` is `[SOURCES][2][SEGMENT]`.
pub struct Output {
    pub spec: Vec<f32>,
    pub wave: Vec<f32>,
}

pub trait Engine {
    /// `mix` is `[2][SEGMENT]`, `mag` its spectrogram `[4][BINS][FRAMES]`.
    fn run(&mut self, mix: &[f32], mag: &[f32]) -> Result<Output, String>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Device {
    Cpu,
    CoreMl,
    WebGpu,
    /// AMD's ROCm, in the server container built for it.
    MiGraphX,
}

impl Device {
    /// The GPU this build can use, if any.
    pub fn gpu() -> Option<Device> {
        if cfg!(all(any(target_os = "macos", target_os = "ios"), target_arch = "aarch64")) {
            Some(Device::CoreMl)
        } else if cfg!(all(target_arch = "x86_64", target_os = "linux", feature = "linux-migraphx")) {
            Some(Device::MiGraphX)
        } else if cfg!(all(target_arch = "x86_64", any(target_os = "windows", all(target_os = "linux", feature = "linux-gpu")))) {
            Some(Device::WebGpu)
        } else {
            None
        }
    }

    /// Best first.
    pub fn available() -> Vec<Device> {
        Device::gpu().into_iter().chain([Device::Cpu]).collect()
    }

    pub fn name(self) -> &'static str {
        match self {
            Device::Cpu => "cpu",
            Device::CoreMl => "coreml",
            Device::WebGpu => "webgpu",
            Device::MiGraphX => "migraphx",
        }
    }
}

pub struct Ort {
    session: Session,
}

/// The tensors a model must take and give, by name and shape.
const INPUTS: [(&str, &[usize]); 2] = [("mix", &[1, 2, SEGMENT]), ("mag", &[1, 4, BINS, FRAMES])];
const OUTPUTS: [(&str, &[usize]); 2] = [("spec", &[1, SOURCES, 4, BINS, FRAMES]), ("wave", &[1, SOURCES, 2, SEGMENT])];

/// Whether the file at `model` loads and has htdemucs_6s's inputs and outputs, as export_model.py writes them. It says
/// that the file can be run, not that it separates well.
pub fn check(model: &Path) -> Result<(), String> {
    let builder = Session::builder(environment()?).map_err(text)?;
    let mut builder = builder.with_optimization_level(GraphOptimizationLevel::Disable).map_err(text)?;
    let session = builder.commit_from_file(model).map_err(text)?;
    fits(&INPUTS, session.inputs())?;
    fits(&OUTPUTS, session.outputs())
}

/// A dimension the file leaves open is accepted: a run checks the lengths it gets.
fn fits(wanted: &[(&str, &[usize])], found: &[Outlet]) -> Result<(), String> {
    for (name, shape) in wanted {
        let fits = found.iter().filter(|o| o.name() == *name).any(|o| match o.dtype() {
            ValueType::Tensor { ty: TensorElementType::Float32, shape: found, .. } => {
                found.len() == shape.len() && found.iter().zip(*shape).all(|(&d, &want)| d < 0 || d == want as i64)
            }
            _ => false,
        });
        if !fits {
            return Err(format!("the model has no {name} of shape {shape:?}"));
        }
    }
    Ok(())
}

/// ONNX Runtime takes one environment in a process, so it is made once and kept: iOS runs every split in the app.
static ENVIRONMENT: std::sync::OnceLock<ort::environment::Environment> = std::sync::OnceLock::new();

fn environment() -> Result<&'static ort::environment::Environment, String> {
    if let Some(made) = ENVIRONMENT.get() {
        return Ok(made);
    }
    let made = ort::init().with_telemetry(false).build().map_err(text)?;
    Ok(ENVIRONMENT.get_or_init(|| made))
}

fn text<E: std::fmt::Display>(error: E) -> String {
    error.to_string()
}

/// Registers MIGraphX in place of `ort::ep::MIGraphX`. AMD's build of ONNX Runtime reads two more options after the
/// standard ones (`max_dynamic_batch`, `compile_batches`, ROCm 7.2.4), which ort's structure ends before: it then takes
/// whatever memory follows as a batch size and fails to start. Zeros there leave both at their defaults.
#[cfg(all(target_arch = "x86_64", target_os = "linux", feature = "linux-migraphx"))]
fn add_migraphx(builder: &mut ort::session::builder::SessionBuilder) -> Result<(), String> {
    use ort::AsPointer;

    #[repr(C)]
    struct Options {
        standard: ort::sys::OrtMIGraphXProviderOptions,
        amd: [u64; 8],
    }
    // SAFETY: all zeros is a value of every field, and both pointers are alive for the call, which copies what it reads
    unsafe {
        let mut options: Options = std::mem::zeroed();
        options.standard.migraphx_mem_limit = usize::MAX;
        let api = ort::api();
        let status = (api.SessionOptionsAppendExecutionProvider_MIGraphX)(builder.ptr_mut(), (&raw const options).cast());
        if !status.0.is_null() {
            let why = std::ffi::CStr::from_ptr((api.GetErrorMessage)(status.0)).to_string_lossy().into_owned();
            (api.ReleaseStatus)(status.0);
            return Err(why);
        }
    }
    Ok(())
}

impl Ort {
    /// `threads` 0 leaves the choice to ONNX Runtime. `cache` holds what CoreML compiles, so that only the first start
    /// of a model waits for it.
    pub fn new(model: &Path, device: Device, threads: usize, cache: &Path) -> Result<Self, String> {
        let mut builder = Session::builder(environment()?).map_err(text)?;
        // Measured with this model on an M4: full graph optimization saves a tenth of the CPU time and takes 1 GB more,
        // and so do ONNX Runtime's memory arena and memory pattern.
        let level = if device == Device::Cpu { GraphOptimizationLevel::Disable } else { GraphOptimizationLevel::Level1 };
        builder = builder.with_optimization_level(level).map_err(text)?;
        builder = builder.with_memory_pattern(false).map_err(text)?;
        if threads > 0 {
            builder = builder.with_intra_threads(threads).map_err(text)?;
        }
        match device {
            Device::Cpu => {
                let provider = ort::ep::CPU::default().with_arena_allocator(false).build();
                builder = builder.with_execution_providers([provider]).map_err(text)?;
            }
            #[cfg(all(any(target_os = "macos", target_os = "ios"), target_arch = "aarch64"))]
            Device::CoreMl => {
                std::fs::create_dir_all(cache).map_err(text)?;
                // On iOS the model stays off the graphics chip: as fast on an iPhone 15 Pro with 1.6 GB instead of 4.1 GB, it
                // needs no entitlement, does not leak when a session is made again, and may go on in the background
                let units = if cfg!(target_os = "ios") {
                    ort::ep::coreml::ComputeUnits::CPUAndNeuralEngine
                } else {
                    ort::ep::coreml::ComputeUnits::All
                };
                let provider = ort::ep::CoreML::default()
                    .with_model_format(ort::ep::coreml::ModelFormat::MLProgram)
                    .with_compute_units(units)
                    .with_static_input_shapes(true)
                    .with_model_cache_dir(cache.display())
                    .build()
                    .error_on_failure();
                builder = builder.with_execution_providers([provider]).map_err(text)?;
            }
            #[cfg(all(target_arch = "x86_64", any(target_os = "windows", all(target_os = "linux", feature = "linux-gpu"))))]
            Device::WebGpu => {
                let provider = ort::ep::WebGPU::default().build().error_on_failure();
                builder = builder.with_execution_providers([provider]).map_err(text)?;
            }
            #[cfg(all(target_arch = "x86_64", target_os = "linux", feature = "linux-migraphx"))]
            Device::MiGraphX => {
                // MIGraphX compiles the model for the card, which takes minutes, and keeps the result in this folder
                if let Some(compiled) = std::env::var_os("ORT_MIGRAPHX_MODEL_CACHE_PATH") {
                    std::fs::create_dir_all(compiled).map_err(text)?;
                }
                add_migraphx(&mut builder)?;
            }
            #[allow(unreachable_patterns)]
            other => return Err(format!("this build cannot use {}", other.name())),
        }
        let _ = cache;
        let session = builder.commit_from_file(model).map_err(text)?;
        Ok(Self { session })
    }
}

impl Engine for Ort {
    fn run(&mut self, mix: &[f32], mag: &[f32]) -> Result<Output, String> {
        let inputs = ort::inputs![
            "mix" => TensorRef::from_array_view(([1usize, 2, SEGMENT], mix)).map_err(text)?,
            "mag" => TensorRef::from_array_view(([1usize, 4, BINS, FRAMES], mag)).map_err(text)?,
        ];
        let outputs = self.session.run(inputs).map_err(text)?;
        let take = |name: &str, len: usize| -> Result<Vec<f32>, String> {
            let (_, data) = outputs.get(name).ok_or_else(|| format!("the model has no output {name}"))?
                .try_extract_tensor::<f32>().map_err(text)?;
            if data.len() != len {
                return Err(format!("the model's output {name} has {} values instead of {len}", data.len()));
            }
            Ok(data.to_vec())
        };
        Ok(Output { spec: take("spec", SOURCES * SPEC_LEN)?, wave: take("wave", SOURCES * 2 * SEGMENT)? })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn outlets(wanted: &[(&str, &[usize])], change: impl Fn(&str, &mut Vec<i64>)) -> Vec<Outlet> {
        wanted
            .iter()
            .map(|(name, shape)| {
                let mut shape: Vec<i64> = shape.iter().map(|&d| d as i64).collect();
                change(name, &mut shape);
                let dimension_symbols = ort::value::SymbolicDimensions::empty(shape.len());
                Outlet::new(*name, ValueType::Tensor { ty: TensorElementType::Float32, shape: shape.into(), dimension_symbols })
            })
            .collect()
    }

    #[test]
    fn takes_the_six_stem_shapes_and_no_others() {
        assert!(fits(&OUTPUTS, &outlets(&OUTPUTS, |_, _| {})).is_ok());
        assert!(fits(&OUTPUTS, &outlets(&OUTPUTS, |_, shape| shape[0] = -1)).is_ok());
        let four_stems = outlets(&OUTPUTS, |_, shape| shape[1] = 4);
        assert!(fits(&OUTPUTS, &four_stems).unwrap_err().contains("spec"));
        assert!(fits(&INPUTS, &outlets(&OUTPUTS, |_, _| {})).is_err());
    }

    /// Run with MT_MODEL=<the released file> to check the shapes against the real model.
    #[test]
    #[ignore]
    fn accepts_the_released_model() {
        check(Path::new(&std::env::var("MT_MODEL").expect("MT_MODEL"))).unwrap();
    }
}

/// A stand-in for tests: source `i` is the mix times `gains[i]`, returned as audio, or with `spectrogram` set, every
/// other source through the spectrogram.
pub struct Fake {
    pub gains: [f32; SOURCES],
    pub spectrogram: bool,
    pub runs: usize,
}

impl Fake {
    pub fn new(gains: [f32; SOURCES]) -> Self {
        Self { gains, spectrogram: false, runs: 0 }
    }
}

impl Engine for Fake {
    fn run(&mut self, mix: &[f32], mag: &[f32]) -> Result<Output, String> {
        self.runs += 1;
        let mut spec = vec![0.0; SOURCES * SPEC_LEN];
        let mut wave = vec![0.0; SOURCES * 2 * SEGMENT];
        for (i, gain) in self.gains.iter().enumerate() {
            if self.spectrogram && i % 2 == 0 {
                for (out, x) in spec[i * SPEC_LEN..][..SPEC_LEN].iter_mut().zip(mag) {
                    *out = x * gain;
                }
            } else {
                for (out, x) in wave[i * 2 * SEGMENT..][..2 * SEGMENT].iter_mut().zip(mix) {
                    *out = x * gain;
                }
            }
        }
        Ok(Output { spec, wave })
    }
}
