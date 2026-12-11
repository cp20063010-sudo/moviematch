# MovieMatch

He thong goi y phim su dung MovieLens Latest Small, item-item adjusted cosine, FastAPI va PostgreSQL.

## Chay local
1. Tao virtual environment.
2. `pip install -r requirements-train.txt`
3. Tai `ml-latest-small` vao `data/`.
4. `python scripts/build_recommendations.py`
5. Khai bao `DATABASE_URL`.
6. `python scripts/load_to_postgres.py`
7. `uvicorn app.main:app --reload`

## Endpoint
- `/`: giao dien tim phim
- `/docs`: Swagger UI
- `/api/movies?q=Toy`: tim phim
- `/api/movies/1/similar`: phim tuong tu
- `/health`: health check

## Deploy
Render Blueprint su dung `render.yaml`. Pipeline training chay offline; Render runtime chi cai `requirements.txt`.
