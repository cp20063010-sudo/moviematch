from sqlalchemy import bindparam, text

SEARCH_MOVIES = text("""
    SELECT movie_id, title, genres, average_rating, rating_count
    FROM movies
    WHERE LOWER(title) LIKE LOWER(:pattern)
    ORDER BY rating_count DESC, average_rating DESC
    LIMIT :limit
""")

GET_MOVIE = text("""
    SELECT movie_id, title, genres, average_rating, rating_count
    FROM movies
    WHERE movie_id = :movie_id
""")

GET_MOVIES_BY_IDS = text("""
    SELECT movie_id, title, genres, average_rating, rating_count
    FROM movies
    WHERE movie_id IN :movie_ids
""").bindparams(bindparam("movie_ids", expanding=True))

GET_SIMILAR_MOVIES = text("""
    SELECT
        m.movie_id,
        m.title,
        m.genres,
        m.average_rating,
        m.rating_count,
        s.similarity,
        s.common_raters,
        s.rank
    FROM movie_similarities AS s
    JOIN movies AS m ON m.movie_id = s.similar_movie_id
    WHERE s.movie_id = :movie_id
    ORDER BY s.rank
    LIMIT :limit
""")

GET_SIMILAR_FOR_SEEDS = text("""
    SELECT
        s.movie_id AS seed_movie_id,
        m.movie_id,
        m.title,
        m.genres,
        m.average_rating,
        m.rating_count,
        s.similarity,
        s.common_raters,
        s.rank
    FROM movie_similarities AS s
    JOIN movies AS m ON m.movie_id = s.similar_movie_id
    WHERE s.movie_id IN :seed_ids
    ORDER BY s.movie_id, s.rank
""").bindparams(bindparam("seed_ids", expanding=True))

GET_DIRECT_SIMILARITY = text("""
    SELECT movie_id, similar_movie_id, similarity, common_raters, rank
    FROM movie_similarities
    WHERE (movie_id = :a AND similar_movie_id = :b)
       OR (movie_id = :b AND similar_movie_id = :a)
""")

GET_ALL_MOVIES_LIGHT = text("""
    SELECT movie_id, title, genres, average_rating, rating_count
    FROM movies
""")

GET_SIMILARITY_COUNTS = text("""
    SELECT
        COUNT(*) AS total_edges,
        COUNT(DISTINCT movie_id) AS covered_movies,
        COALESCE(AVG(similarity), 0) AS avg_similarity,
        COALESCE(AVG(common_raters), 0) AS avg_common_raters
    FROM movie_similarities
""")

GET_FEATURED_MOVIES = text("""
    SELECT movie_id, title, genres, average_rating, rating_count
    FROM movies
    WHERE rating_count >= 50
    ORDER BY rating_count DESC, average_rating DESC
    LIMIT :limit
""")
