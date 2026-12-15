"""Song library usage is owned, durable, and ranked before the history cap."""

import sqlite3
from concurrent.futures import ThreadPoolExecutor

from backend import config, db, library
from separator.options import SeparationOptions


def _submit(client, url="https://example.test/track"):
    response = client.post("/api/jobs", data={"url": url})
    assert response.status_code == 200
    return response.json()["song_id"]


def _work(song):
    with sqlite3.connect(config.DB_PATH) as conn:
        return conn.execute(
            "SELECT job_id FROM library_song_jobs WHERE song_id=? ORDER BY job_id DESC",
            (song,),
        ).fetchone()[0]


def _ids(client, sort="activity"):
    return [song["id"] for song in client.get(f"/api/songs?sort={sort}").json()]


def test_usage_is_explicit_owned_and_private(client, other_client):
    song = _submit(client)
    assert other_client.post(f"/api/songs/{song}/open").status_code == 404
    summary = client.get(f"/api/songs/{song}").json()["summary"]
    assert summary["open_count"] == 0
    assert client.post(f"/api/songs/{song}/open").json() == {
        "id": song,
        "open_count": 1,
    }
    assert client.get(f"/api/songs/{song}").json()["summary"]["open_count"] == 1
    assert client.post(f"/api/songs/{song}/open").json()["open_count"] == 2
    db.init_db()
    assert client.get(f"/api/songs/{song}").json()["summary"]["open_count"] == 2


def test_concurrent_opens_do_not_lose_increments(client):
    song = _submit(client)
    owner = client.get("/api/auth/me").json()["id"]
    with ThreadPoolExecutor(max_workers=8) as pool:
        counts = list(pool.map(lambda _: db.record_song_open(song, owner), range(40)))
    assert sorted(count for count in counts if count is not None) == list(range(1, 41))
    assert client.get(f"/api/songs/{song}").json()["summary"]["open_count"] == 40


def test_ranking_precedes_history_limit_and_current_stays_newest(client):
    owner = client.get("/api/auth/me").json()["id"]
    songs = []
    for n in range(51):
        submitted = db.insert_job(
            owner, "url", f"https://example.test/track-{n}", SeparationOptions()
        )
        assert submitted.work_id is not None
        songs.append(submitted.song_id)
        db.mark_failed(submitted.work_id, "ranking fixture")
    oldest = songs[0]
    assert client.post(f"/api/songs/{oldest}/open").status_code == 200
    with sqlite3.connect(config.DB_PATH) as conn:
        conn.execute(
            "UPDATE jobs SET created_at=1 WHERE id=(SELECT job_id "
            "FROM library_song_jobs WHERE song_id=?)",
            (oldest,),
        )
    activity = client.get("/api/songs").json()
    popular = client.get("/api/songs?sort=usage").json()
    added = client.get("/api/songs?sort=added").json()
    assert len(activity) == len(popular) == len(added) == 50
    assert activity[0]["id"] == popular[0]["id"] == oldest
    assert oldest not in [song["id"] for song in added]
    assert client.get("/api/songs/current").json()["id"] == songs[-1]
    assert client.get("/api/songs?sort=invalid").status_code == 422


def test_current_uses_latest_song_independent_of_library_sort(client):
    older = _submit(client, "https://example.test/older")
    newer = _submit(client, "https://example.test/newer")
    assert client.post(f"/api/songs/{older}/open").status_code == 200
    assert client.get("/api/songs?sort=usage").json()[0]["id"] == older
    assert client.get("/api/songs?sort=added").json()[0]["id"] == newer
    assert client.get("/api/songs/current").json()["id"] == newer


def test_new_library_songs_default_usage_to_zero(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "library.sqlite")
    db.init_db()
    with sqlite3.connect(config.DB_PATH) as conn:
        conn.execute("INSERT INTO library_songs (session_id) VALUES ('owner')")
        row = conn.execute(
            "SELECT open_count FROM library_songs WHERE session_id='owner'"
        ).fetchone()
    assert row == (0,)


def test_activity_follows_events_not_popularity_or_clock(
    client, other_client, monkeypatch
):
    monkeypatch.setattr(db.time, "time", lambda: 1234567890)
    popular = _submit(client, "https://example.test/popular")
    selected = _submit(client, "https://example.test/selected")
    other = _submit(other_client, "https://example.test/other")
    for _ in range(3):
        assert client.post(f"/api/songs/{popular}/open").status_code == 200
    assert client.post(f"/api/songs/{selected}/open").status_code == 200
    assert _ids(client) == [selected, popular]
    assert _ids(client, "usage") == [popular, selected]
    assert other_client.post(f"/api/songs/{popular}/open").status_code == 404
    assert _ids(other_client) == [other]
    assert _ids(client) == [selected, popular]

    db.mark_done(_work(popular), [])
    assert _ids(client) == [popular, selected]
    assert client.post(f"/api/songs/{selected}/open").status_code == 200
    assert _ids(client) == [selected, popular]
    db.mark_done(_work(popular), [])
    assert _ids(client) == [popular, selected]
    db.init_db()
    assert _ids(client) == [popular, selected]


def test_regeneration_publication_moves_existing_song_to_top(client):
    older = _submit(client, "https://example.test/regenerated")
    newer = _submit(client, "https://example.test/opened")
    original = _work(older)
    db.mark_done(original, [])
    assert client.post(f"/api/songs/{newer}/open").status_code == 200
    with sqlite3.connect(config.DB_PATH) as conn:
        work = conn.execute(
            "INSERT INTO jobs(session_id,status,source_type,source_value,options_json,"
            "created_at,internal) SELECT 'internal:song-regeneration','running',"
            "source_type,source_value,options_json,created_at,1 FROM jobs WHERE id=?",
            (original,),
        ).lastrowid
        operation = conn.execute(
            "INSERT INTO song_regeneration_operations"
            "(song_id,digest,status,created_at) VALUES ('fixture','digest','running',0)"
        ).lastrowid
        conn.execute(
            "INSERT INTO song_regeneration_items"
            "(operation_id,original_job_id,work_job_id,state) VALUES (?,?,?,'running')",
            (operation, original, work),
        )
    assert work is not None
    db.publish_regeneration(work, original, "generation", [], None, None, None)
    assert _ids(client) == [older, newer]
    assert client.post(f"/api/songs/{newer}/open").status_code == 200
    assert _ids(client) == [newer, older]


def test_activity_migration_preserves_existing_counts(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "old.sqlite")
    with sqlite3.connect(config.DB_PATH) as conn:
        conn.execute(
            "CREATE TABLE library_songs "
            "(id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, "
            "open_count INTEGER NOT NULL DEFAULT 0)"
        )
        conn.execute("INSERT INTO library_songs VALUES (42, 'owner', 7)")
    db.init_db()
    db.init_db()
    with sqlite3.connect(config.DB_PATH) as conn:
        assert conn.execute(
            "SELECT id,session_id,open_count,activity_seq FROM library_songs"
        ).fetchall() == [(42, "owner", 7, 0)]


def test_activity_merge_preserves_latest_marker(client):
    first = _submit(client, "https://example.test/first")
    middle = _submit(client, "https://example.test/middle")
    last = _submit(client, "https://example.test/last")
    for song in (first, middle, last):
        assert client.post(f"/api/songs/{song}/open").status_code == 200
    with db._session() as conn:
        library.merge_songs(conn, first, last)
    assert _ids(client) == [first, middle]
    assert client.get(f"/api/songs/{first}").json()["summary"]["open_count"] == 2


def test_unranked_ties_are_deterministic(client, monkeypatch):
    monkeypatch.setattr(db.time, "time", lambda: 1234567890)
    first = _submit(client, "https://example.test/tie-first")
    second = _submit(client, "https://example.test/tie-second")
    assert _ids(client) == [second, first]
    db.init_db()
    assert _ids(client) == [second, first]


def test_existing_completed_work_sets_initial_activity_order(client):
    older = _submit(client, "https://example.test/older-completed-last")
    newer = _submit(client, "https://example.test/newer-completed-first")
    with sqlite3.connect(config.DB_PATH) as conn:
        conn.executemany(
            "UPDATE jobs SET status='done',created_at=?,finished_at=? WHERE id=?",
            [(1, 30, _work(older)), (20, 25, _work(newer))],
        )
    assert _ids(client) == [older, newer]
    assert _ids(client, "added") == [newer, older]
