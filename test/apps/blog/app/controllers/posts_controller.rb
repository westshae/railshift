# typed: strict
# frozen_string_literal: true

class PostsController < ApplicationController
  sig { void }
  def index
    posts = PostResource.all(params)
    respond_with(posts)
  end

  sig { void }
  def show
    post = PostResource.find(params)
    respond_with(post)
  end

  sig { void }
  def create
    post = PostResource.build(params)

    if post.save
      render jsonapi: post, status: 201
    else
      render jsonapi_errors: post
    end
  end

  sig { void }
  def update
    post = PostResource.find(params)

    if post.update_attributes
      render jsonapi: post
    else
      render jsonapi_errors: post
    end
  end

  sig { void }
  def destroy
    post = PostResource.find(params)

    if post.destroy
      render jsonapi: { meta: {} }, status: 200
    else
      render jsonapi_errors: post
    end
  end
end
