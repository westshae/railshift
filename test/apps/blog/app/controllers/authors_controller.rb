# typed: strict
# frozen_string_literal: true

class AuthorsController < ApplicationController
  sig { void }
  def index
    authors = AuthorResource.all(params)
    respond_with(authors)
  end

  sig { void }
  def show
    author = AuthorResource.find(params)
    respond_with(author)
  end

  sig { void }
  def create
    author = AuthorResource.build(params)

    if author.save
      render jsonapi: author, status: 201
    else
      render jsonapi_errors: author
    end
  end

  sig { void }
  def update
    author = AuthorResource.find(params)

    if author.update_attributes
      render jsonapi: author
    else
      render jsonapi_errors: author
    end
  end

  sig { void }
  def destroy
    author = AuthorResource.find(params)

    if author.destroy
      render jsonapi: { meta: {} }, status: 200
    else
      render jsonapi_errors: author
    end
  end
end
