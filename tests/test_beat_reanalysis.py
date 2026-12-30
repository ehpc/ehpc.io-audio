from audio_samples import tone_wav
from test_admin_regeneration import original

from backend import config, coverage, db
from separator.options import SeparationOptions
from separator.pitch import PitchAnalysis, PitchTrack, pitch_to_json


def test_analyze_beats_queues_snapshot_for_legacy_pitch(client, monkeypatch):
    owner = client.get("/api/auth/me").json()["id"]
    audio = tone_wav((440,), 0.3)
    job_id, _ = original(owner, audio, options=SeparationOptions(detect_pitch=True))
    legacy = pitch_to_json(PitchAnalysis(0.3, 0.3, [PitchTrack("vocals", [])]))
    monkeypatch.setattr(coverage, "known_signatures", lambda options: {"pitch": "same"})
    directory = config.RESULTS_DIR / str(job_id)
    directory.mkdir(parents=True, exist_ok=True)
    (directory / ".pitch-vocals.mp3").write_bytes(b"reference")
    with db._session() as conn:
        conn.execute(
            "UPDATE jobs SET pitch_json=?, coverage_json=? WHERE id=?",
            (legacy, '{"pitch": "same"}', job_id),
        )
    response = client.post(f"/api/jobs/{job_id}/analyze-beats")
    assert response.status_code == 200
    work_id = response.json()["work_id"]
    assert work_id and work_id != job_id
    queued = db.get_job(work_id)
    assert queued is not None and queued.options.detect_pitch
    assert (config.UPLOADS_DIR / str(work_id) / "original.wav").read_bytes() == audio
    retained = db.get_job(job_id)
    assert retained is not None and retained.pitch_json == legacy
