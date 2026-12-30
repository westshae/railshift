# frozen_string_literal: true

Rails.application.routes.draw do
  scope path: '/api/v1', defaults: { format: :jsonapi } do
    resources :authors
    resources :posts
  end
end
