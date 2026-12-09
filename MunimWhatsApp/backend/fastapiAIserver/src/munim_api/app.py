"""FastAPI application factory wrapping the munim_agent library."""

from __future__ import annotations

import hmac
import json
import logging
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import ValidationError

from munim_agent import AgentResponse, MunimService, STTError, TranscriptionResult
from munim_api.config import ApiConfig
from munim_api.schemas import (
    AudioProcessResponse,
    ConfirmationCallbackRequest,
    HealthResponse,
    JobStatusResponse,
    ResumeRequest,
    TextProcessRequest,
    VoiceAcceptedResponse,
    VoiceMetadata,
)
from munim_api.worker import VoiceJobManager

logger = logging.getLogger(__name__)


def _configure_api_logging() -> None:
    pkg_logger = logging.getLogger("munim_api")
    if pkg_logger.level == logging.NOTSET:
        pkg_logger.setLevel(logging.INFO)
    if not pkg_logger.handlers and not logging.getLogger().handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(logging.Formatter("%(levelname)s:     %(name)s - %(message)s"))
        pkg_logger.addHandler(handler)


def _read_audio_upload(file: UploadFile, max_bytes: int) -> tuple[bytes, str]:
    data = file.file.read(max_bytes + 1)
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded audio file is empty.")
    if len(data) > max_bytes:
        max_mb = max_bytes // (1024 * 1024)
        raise HTTPException(
            status_code=413,
            detail=f"Uploaded audio exceeds maximum allowed size of {max_mb} MB.",
        )
    return data, file.filename or "audio.ogg"


def _get_service(request: Request) -> MunimService:
    svc = getattr(request.app.state, "service", None)
    if svc is None:
        raise HTTPException(status_code=503, detail="MunimService is not initialized.")
    return svc


def _get_job_manager(request: Request) -> VoiceJobManager:
    mgr = getattr(request.app.state, "job_manager", None)
    if mgr is None:
        raise HTTPException(status_code=503, detail="VoiceJobManager is not initialized.")
    return mgr


def _verify_api_key(request: Request, api_config: ApiConfig) -> None:
    if not api_config.api_key:
        return
    provided = request.headers.get(api_config.api_key_header)
    if not provided or not hmac.compare_digest(provided, api_config.api_key):
        raise HTTPException(status_code=401, detail="Invalid or missing API key.")


async def _parse_metadata_part(raw_meta: Any, field_name: str) -> VoiceMetadata:
    if raw_meta is None:
        raise HTTPException(
            status_code=400,
            detail=f"Missing required metadata form field '{field_name}'.",
        )
    if isinstance(raw_meta, str):
        raw_text = raw_meta
    elif hasattr(raw_meta, "read"):
        raw_bytes = await raw_meta.read()
        raw_text = raw_bytes.decode("utf-8", errors="replace")
    else:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported metadata field type for '{field_name}'.",
        )
    try:
        parsed = json.loads(raw_text)
    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid JSON in '{field_name}': {exc}",
        ) from exc
    try:
        return VoiceMetadata.model_validate(parsed)
    except ValidationError as exc:
        raise HTTPException(
            status_code=422,
            detail=f"Invalid metadata fields in '{field_name}': {exc}",
        ) from exc


def create_app(
    service: MunimService | None = None,
    max_audio_mb: int | None = None,
    api_config: ApiConfig | None = None,
) -> FastAPI:
    """Build a FastAPI application backed by MunimService."""
    _configure_api_logging()
    resolved_api_config = api_config or ApiConfig.from_env()
    resolved_max_mb = max_audio_mb if max_audio_mb is not None else resolved_api_config.max_audio_mb
    max_audio_bytes = max(1, resolved_max_mb) * 1024 * 1024

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        owns_service = service is None
        active_service = service or MunimService.from_env()
        app.state.service = active_service
        active_service.warmup()
        if getattr(app.state, "job_manager", None) is None:
            app.state.job_manager = VoiceJobManager(
                service=active_service,
                max_workers=resolved_api_config.worker_threads,
            )
        try:
            yield
        finally:
            mgr = getattr(app.state, "job_manager", None)
            if mgr is not None:
                mgr.shutdown()
            if owns_service:
                active_service.close()

    app = FastAPI(
        title="MunimAgentic API",
        version="0.1.0",
        description="FastAPI wrapper for MunimAgentic (Whisper STT + LangChain Ledger Agent).",
        lifespan=lifespan,
    )
    if resolved_api_config.cors_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=resolved_api_config.cors_origins,
            allow_credentials=True,
            allow_methods=["*"],
            allow_headers=["*"],
        )
    if service is not None:
        app.state.service = service
        app.state.job_manager = VoiceJobManager(
            service=service,
            max_workers=resolved_api_config.worker_threads,
        )

    @app.get("/health", response_model=HealthResponse)
    def health(request: Request) -> HealthResponse:
        svc = _get_service(request)
        return HealthResponse(
            status="ok",
            llm_provider=svc.config.provider,
            model_name=svc.config.model_name,
            ledger_provider=svc.config.ledger_provider,
            stt_model_size=svc.stt_config.model_size,
            stt_loaded=svc.transcriber.is_loaded,
        )

    @app.post("/v1/text/process", response_model=AgentResponse)
    def process_text(request: Request, body: TextProcessRequest) -> AgentResponse:
        _verify_api_key(request, resolved_api_config)
        svc = _get_service(request)
        return svc.process_text(
            text=body.text,
            confidence=body.confidence,
            thread_id=body.thread_id,
            low_confidence_words=body.low_confidence_words or None,
        )

    @app.post("/v1/threads/{thread_id}/resume", response_model=AgentResponse)
    def resume_thread(request: Request, thread_id: str, body: ResumeRequest) -> AgentResponse:
        _verify_api_key(request, resolved_api_config)
        svc = _get_service(request)
        return svc.resume(thread_id=thread_id, selection=body.selection)

    @app.post("/v1/audio/transcribe", response_model=TranscriptionResult)
    def transcribe_audio(
        request: Request,
        file: UploadFile = File(...),
        lang: str | None = Form(None),
    ) -> TranscriptionResult:
        _verify_api_key(request, resolved_api_config)
        svc = _get_service(request)
        effective_lang = lang if (lang is not None and lang.strip()) else svc.stt_config.default_lang
        data, filename = _read_audio_upload(file, max_bytes=max_audio_bytes)
        logger.info("Received audio file '%s' (%d bytes, lang=%s)", filename, len(data), effective_lang)
        try:
            return svc.transcribe_bytes(data=data, filename=filename, lang=effective_lang)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except STTError as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    @app.post("/v1/audio/process", response_model=AudioProcessResponse)
    def process_audio(
        request: Request,
        file: UploadFile = File(...),
        lang: str | None = Form(None),
        thread_id: str | None = Form(None),
    ) -> AudioProcessResponse:
        _verify_api_key(request, resolved_api_config)
        svc = _get_service(request)
        effective_lang = lang if (lang is not None and lang.strip()) else svc.stt_config.default_lang
        data, filename = _read_audio_upload(file, max_bytes=max_audio_bytes)
        logger.info("Received audio file '%s' (%d bytes, lang=%s)", filename, len(data), effective_lang)
        try:
            transcription, result = svc.process_audio_bytes(
                data=data,
                filename=filename,
                lang=effective_lang,
                thread_id=thread_id,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except STTError as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        return AudioProcessResponse(transcription=transcription, result=result)

    @app.post("/v1/voice", status_code=202, response_model=VoiceAcceptedResponse)
    async def ingest_voice(request: Request) -> VoiceAcceptedResponse:
        _verify_api_key(request, resolved_api_config)
        svc = _get_service(request)
        mgr = _get_job_manager(request)

        form = await request.form()
        audio_part = form.get(resolved_api_config.voice_audio_field)
        if audio_part is None or not hasattr(audio_part, "file"):
            raise HTTPException(
                status_code=400,
                detail=f"Missing required audio file field '{resolved_api_config.voice_audio_field}'.",
            )
        audio_bytes, filename = _read_audio_upload(audio_part, max_bytes=max_audio_bytes)
        metadata = await _parse_metadata_part(
            form.get(resolved_api_config.voice_metadata_field),
            field_name=resolved_api_config.voice_metadata_field,
        )

        raw_lang = form.get("lang")
        effective_lang = (
            raw_lang.strip()
            if isinstance(raw_lang, str) and raw_lang.strip()
            else svc.stt_config.default_lang
        )
        logger.info(
            "Received voice file '%s' (%d bytes, correlationId=%s, voiceNoteId=%s, lang=%s)",
            filename,
            len(audio_bytes),
            metadata.correlationId,
            metadata.voiceNoteId,
            effective_lang,
        )
        job, duplicate = mgr.submit_voice(
            audio_bytes=audio_bytes,
            filename=filename,
            metadata=metadata,
            lang=effective_lang,
        )
        return VoiceAcceptedResponse(
            accepted=True,
            duplicate=duplicate,
            correlationId=job.correlation_id,
            voiceNoteId=job.voice_note_id,
            status=job.status,
        )

    @app.post(
        "/v1/confirmations/callback",
        status_code=202,
        response_model=JobStatusResponse,
    )
    def confirmation_callback(
        request: Request,
        body: ConfirmationCallbackRequest,
    ) -> JobStatusResponse:
        _verify_api_key(request, resolved_api_config)
        mgr = _get_job_manager(request)
        try:
            job = mgr.submit_confirmation(body)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        return job.to_status()

    @app.get("/v1/jobs/{correlation_id}", response_model=JobStatusResponse)
    def get_job_status(request: Request, correlation_id: str) -> JobStatusResponse:
        _verify_api_key(request, resolved_api_config)
        mgr = _get_job_manager(request)
        job = mgr.get_job(correlation_id)
        if job is None:
            raise HTTPException(status_code=404, detail=f"Job '{correlation_id}' not found.")
        return job

    return app
