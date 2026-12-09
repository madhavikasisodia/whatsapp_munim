"""Background job manager for async voice processing and Server A result callbacks."""

from __future__ import annotations

import logging
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any

from munim_agent import (
    AgentResponse,
    MunimService,
    ServerARequestContext,
    server_a_request_context,
)
from munim_api.schemas import (
    ConfirmationCallbackRequest,
    JobStatusResponse,
    VoiceMetadata,
)

logger = logging.getLogger(__name__)


@dataclass
class _VoiceJob:
    correlation_id: str
    voice_note_id: str
    whatsapp_message_id: str
    status: str = "queued"
    confirmation_id: str | None = None
    transcript: str | None = None
    reply_text: str | None = None
    error: str | None = None
    callback_delivered: bool = False
    settled_event: threading.Event = field(default_factory=threading.Event)

    def to_status(self) -> JobStatusResponse:
        return JobStatusResponse(
            correlationId=self.correlation_id,
            voiceNoteId=self.voice_note_id,
            whatsappMessageId=self.whatsapp_message_id,
            status=self.status,
            confirmation_id=self.confirmation_id,
            transcript=self.transcript,
            replyText=self.reply_text,
            error=self.error,
            callback_delivered=self.callback_delivered,
        )


class VoiceJobManager:
    """Runs Whisper STT + MunimAgent jobs asynchronously and delivers Server A callbacks."""

    def __init__(self, service: MunimService, max_workers: int = 2) -> None:
        self.service = service
        self._executor = ThreadPoolExecutor(
            max_workers=max(1, max_workers),
            thread_name_prefix="munim-voice",
        )
        self._lock = threading.Lock()
        self._jobs_by_corr: dict[str, _VoiceJob] = {}
        self._corr_by_confirm: dict[str, str] = {}

    def submit_voice(
        self,
        audio_bytes: bytes,
        filename: str,
        metadata: VoiceMetadata,
        lang: str,
    ) -> tuple[_VoiceJob, bool]:
        """Enqueue a voice note or deduplicate an active/completed correlationId."""
        with self._lock:
            existing = self._jobs_by_corr.get(metadata.correlationId)
            if existing is not None and existing.status != "failed":
                return existing, True

            job = _VoiceJob(
                correlation_id=metadata.correlationId,
                voice_note_id=metadata.voiceNoteId,
                whatsapp_message_id=metadata.whatsappMessageId,
                status="queued",
            )
            self._jobs_by_corr[job.correlation_id] = job

        self._executor.submit(self._run_voice_job, job, audio_bytes, filename, lang)
        return job, False

    def submit_confirmation(self, req: ConfirmationCallbackRequest) -> _VoiceJob:
        """Resume a paused voice job using Server A's confirmation callback payload."""
        with self._lock:
            corr_id = req.request_id
            if not corr_id and req.confirmation_id:
                corr_id = self._corr_by_confirm.get(req.confirmation_id)
            if not corr_id or corr_id not in self._jobs_by_corr:
                raise KeyError("No matching pending confirmation job found.")

            job = self._jobs_by_corr[corr_id]
            active_conf_id = req.confirmation_id or job.confirmation_id
            job.status = "processing"
            job.settled_event.clear()

        if req.status in {"cancelled", "expired", "rejected"}:
            selection: Any = "Cancel"
        else:
            selection = req.selected_option or req.choice or "Cancel"

        self._executor.submit(self._run_resume_job, job, selection, active_conf_id)
        return job

    def get_job(self, correlation_id: str) -> JobStatusResponse | None:
        """Return a snapshot of a job by correlationId."""
        with self._lock:
            job = self._jobs_by_corr.get(correlation_id)
            return job.to_status() if job is not None else None

    def wait_for_job(self, correlation_id: str, timeout: float = 5.0) -> JobStatusResponse | None:
        """Wait until the job pauses for confirmation or finishes."""
        with self._lock:
            job = self._jobs_by_corr.get(correlation_id)
        if job is None:
            return None
        job.settled_event.wait(timeout=timeout)
        return self.get_job(correlation_id)

    def shutdown(self) -> None:
        """Wait for running worker tasks to finish and shut down the threadpool."""
        self._executor.shutdown(wait=True)

    def _run_voice_job(
        self,
        job: _VoiceJob,
        audio_bytes: bytes,
        filename: str,
        lang: str,
    ) -> None:
        with self._lock:
            job.status = "processing"

        ctx = ServerARequestContext(
            correlation_id=job.correlation_id,
            voice_note_id=job.voice_note_id,
            whatsapp_message_id=job.whatsapp_message_id,
        )
        try:
            with server_a_request_context(ctx):
                transcription, response = self.service.process_audio_bytes(
                    data=audio_bytes,
                    filename=filename,
                    lang=lang,
                    thread_id=job.correlation_id,
                )
            with self._lock:
                job.transcript = transcription.transcript
            self._handle_agent_response(job, response)
        except Exception as exc:
            logger.exception("Voice job %s failed", job.correlation_id)
            self._deliver_failure(job, str(exc))
        finally:
            job.settled_event.set()

    def _run_resume_job(
        self,
        job: _VoiceJob,
        selection: Any,
        confirmation_id: str | None,
    ) -> None:
        ctx = ServerARequestContext(
            correlation_id=job.correlation_id,
            voice_note_id=job.voice_note_id,
            whatsapp_message_id=job.whatsapp_message_id,
            confirmation_id=confirmation_id,
        )
        try:
            with server_a_request_context(ctx):
                response = self.service.resume(
                    thread_id=job.correlation_id,
                    selection=selection,
                )
            self._handle_agent_response(job, response)
        except Exception as exc:
            logger.exception("Resume job %s failed", job.correlation_id)
            self._deliver_failure(job, str(exc))
        finally:
            job.settled_event.set()

    def _handle_agent_response(self, job: _VoiceJob, response: AgentResponse) -> None:
        if response.status == "needs_confirmation":
            conf_id = response.confirmation.confirmation_id if response.confirmation else None
            with self._lock:
                job.status = "awaiting_confirmation"
                job.confirmation_id = conf_id
                if conf_id:
                    self._corr_by_confirm[conf_id] = job.correlation_id
            return

        if response.status in {"completed", "cancelled"}:
            status_str = "processed" if response.status == "completed" else "cancelled"
            reply_text = (response.summary or "Done.").strip()
            payload: dict[str, Any] = {
                "success": True,
                "correlationId": job.correlation_id,
                "voiceNoteId": job.voice_note_id,
                "status": status_str,
                "transcript": job.transcript or "",
                "replyText": reply_text,
            }
            with self._lock:
                job.status = response.status
                job.reply_text = reply_text
            self._post_callback(job, payload)
            return

        err_msg = response.error or response.summary or "Agent execution failed."
        self._deliver_failure(job, err_msg)

    def _deliver_failure(self, job: _VoiceJob, error_msg: str) -> None:
        with self._lock:
            job.status = "failed"
            job.error = error_msg
            transcript = job.transcript or ""
        payload: dict[str, Any] = {
            "success": False,
            "correlationId": job.correlation_id,
            "voiceNoteId": job.voice_note_id,
            "status": "failed",
            "transcript": transcript,
            "error": error_msg,
        }
        self._post_callback(job, payload)

    def _post_callback(self, job: _VoiceJob, payload: dict[str, Any]) -> None:
        sender = getattr(self.service.provider, "send_result_callback", None)
        if not callable(sender):
            return
        try:
            sender(payload)
            with self._lock:
                job.callback_delivered = True
        except Exception as exc:
            logger.exception("Result callback failed for %s", job.correlation_id)
            with self._lock:
                job.error = f"Callback failed: {exc}"
